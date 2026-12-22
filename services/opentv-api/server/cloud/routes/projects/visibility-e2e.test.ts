import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import test from 'node:test';
import { Hono } from 'hono';
import { Client, Pool } from 'pg';
import type { WorkspaceActor } from '../../../../../../packages/opentv-shared/cloud-contracts.ts';
import { migrate } from '../../../db/migrate.ts';
import { digest } from '../../auth/amr.ts';
import { sessionCookie, type CloudEnv } from '../../auth/session.ts';
import { Denied, fenceCredential, issue, subject } from '../../pilot/access.ts';
import type { Storage } from '../../storage/index.ts';
import { assets } from '../assets/index.ts';
import { projects } from './index.ts';

const TV_DB_URL = process.env.OPENTV_TEST_DATABASE_URL;

function createFakeTvStorage(): { storage: Storage; objects: Map<string, Buffer> } {
  const objects = new Map<string, Buffer>();
  const bucket = 'tv-e2e-bucket';
  const client = {
    config: { bucket },
    async send(cmd: { constructor?: { name?: string }; input?: Record<string, unknown> }) {
      const name = cmd.constructor?.name ?? '';
      const input = cmd.input ?? {};
      if (name === 'HeadObjectCommand') {
        const key = String(input.Key ?? '');
        const buf = objects.get(key);
        if (!buf) {
          const err = new Error('NotFound');
          err.name = 'NotFound';
          throw err;
        }
        return { ContentLength: buf.byteLength };
      }
      if (name === 'CopyObjectCommand') {
        const dest = String(input.Key ?? '');
        const copySource = String(input.CopySource ?? '');
        const srcKey = copySource.startsWith(`${bucket}/`) ? copySource.slice(bucket.length + 1) : copySource;
        const buf = objects.get(srcKey);
        if (!buf) throw new Error(`Missing source ${srcKey}`);
        objects.set(dest, Buffer.from(buf));
        return {};
      }
      if (name === 'DeleteObjectCommand') {
        objects.delete(String(input.Key ?? ''));
        return {};
      }
      return {};
    },
  };
  const storage = {
    bucket,
    client,
    async exists(key: string) {
      return objects.has(key);
    },
    async begin(_key: string) {
      return `mp-${randomUUID()}`;
    },
    async signPart(key: string, _uploadId: string, partNumber: number, _len: number) {
      return `https://s3.tv.test/${bucket}/${key}?part=${partNumber}`;
    },
    async complete(key: string, _uploadId: string, _parts: unknown[]) {
      if (!objects.has(key)) objects.set(key, Buffer.from('uploaded-tv-bytes'));
    },
    async abort() {},
    async hash(key: string) {
      const buf = objects.get(key);
      if (!buf) throw new Error(`Missing ${key}`);
      return createHash('sha256').update(buf).digest('hex');
    },
    async signGet(key: string) {
      if (!objects.has(key)) return undefined;
      return `https://s3.tv.test/${bucket}/${key}?X-Amz-Expires=900`;
    },
  } as unknown as Storage;
  return { storage, objects };
}

test(
  'E2E OpenTV Live-PG Matrix (Reviews #04 & #07): all roles x projects/canvases/assets/sign/copy/uploads/mid-upload-private/CAS-dedup/Pilot-credential-revocation',
  { skip: !TV_DB_URL },
  async () => {
    const adminClient = new Client({ connectionString: TV_DB_URL! });
    await adminClient.connect();
    try {
      await migrate(adminClient);
    } finally {
      await adminClient.end();
    }

    const pool = new Pool({ connectionString: TV_DB_URL! });
    try {
      const { storage, objects } = createFakeTvStorage();
      let currentActor: WorkspaceActor;
      let currentSessionSecret: string | undefined;

      const app = new Hono<CloudEnv>();
      app.use('*', async (c, next) => {
        c.set('actor', currentActor);
        if (currentSessionSecret) c.set('sessionSecret', currentSessionSecret);
        await next();
      });
      app.route('/projects', projects(pool));
      app.route('/assets', assets(pool, storage));
      app.post('/pilot/issue/:project', async (c) => {
        const body = (await c.req.json()) as { write: boolean };
        try {
          const issued = await issue(pool, c, c.req.param('project'), 'pilot', body.write);
          return c.json(issued, 201);
        } catch (err) {
          if (err instanceof Denied) return c.json({ error: err.message }, err.status);
          throw err;
        }
      });
      app.post('/pilot/use/:cred', async (c) => {
        try {
          const sub = await subject(pool, c, c.req.param('cred'));
          return c.json({ projectId: sub.projectId, writable: sub.writable });
        } catch (err) {
          if (err instanceof Denied) return c.json({ error: err.message }, err.status);
          throw err;
        }
      });

      const wsTeam = `tv-team-${randomUUID().slice(0, 8)}`;
      const wsPersonal = `tv-personal-${randomUUID().slice(0, 8)}`;
      const wsOther = `tv-other-${randomUUID().slice(0, 8)}`;

      const personalOwner: WorkspaceActor = {
        appUserId: 'u-a',
        workspaceId: wsPersonal,
        workspaceType: 'personal',
        memberId: 'm-pa',
        role: 'owner',
        writable: true,
      };
      const ownerA: WorkspaceActor = {
        appUserId: 'u-a',
        workspaceId: wsTeam,
        workspaceType: 'team',
        memberId: 'm-a',
        role: 'owner',
        writable: true,
      };
      const admin: WorkspaceActor = {
        appUserId: 'u-adm',
        workspaceId: wsTeam,
        workspaceType: 'team',
        memberId: 'm-adm',
        role: 'admin',
        writable: true,
      };
      const editorB: WorkspaceActor = {
        appUserId: 'u-b',
        workspaceId: wsTeam,
        workspaceType: 'team',
        memberId: 'm-b',
        role: 'member',
        writable: true,
      };
      const viewer: WorkspaceActor = {
        appUserId: 'u-v',
        workspaceId: wsTeam,
        workspaceType: 'team',
        memberId: 'm-v',
        role: 'member',
        writable: false,
      };
      const frozenOwnerA: WorkspaceActor = { ...ownerA, writable: false };
      const outsider: WorkspaceActor = {
        appUserId: 'u-out',
        workspaceId: wsOther,
        workspaceType: 'team',
        memberId: 'm-out',
        role: 'owner',
        writable: true,
      };

      const req = async (
        actor: WorkspaceActor,
        method: string,
        path: string,
        body?: unknown,
        secret?: string,
      ) => {
        currentActor = actor;
        currentSessionSecret = secret;
        const headers: Record<string, string> = {};
        if (body !== undefined) headers['Content-Type'] = 'application/json';
        if (secret) headers.Cookie = `${sessionCookie}=${secret}`;
        return app.request(path, {
          method,
          headers,
          body: body !== undefined ? JSON.stringify(body) : undefined,
        });
      };

      // 1. Personal workspace creates 'private' and rejects 'team' (400).
      const pRes = await req(personalOwner, 'POST', '/projects', { title: 'Personal Story' });
      assert.equal(pRes.status, 201);
      const pData = (await pRes.json()) as { project: { id: string; visibility: string } };
      assert.equal(pData.project.visibility, 'private');
      assert.equal(
        (await req(personalOwner, 'PATCH', `/projects/${pData.project.id}/visibility`, { visibility: 'team' })).status,
        400,
      );

      // 2. Team workspace: Owner A creates Project P (defaults 'team') and Editor B creates Project Q (defaults 'team').
      const aRes = await req(ownerA, 'POST', '/projects', { title: 'Team Commercial P' });
      assert.equal(aRes.status, 201);
      const { project: projP, canvas: canvasP } = (await aRes.json()) as {
        project: { id: string; visibility: string };
        canvas: { id: string; revision: string };
      };
      assert.equal(projP.visibility, 'team');

      const bRes = await req(editorB, 'POST', '/projects', { title: 'Editor B Project Q' });
      assert.equal(bRes.status, 201);
      const { project: projQ } = (await bRes.json()) as { project: { id: string } };

      // 3. Seed an asset inside Project P (real blob in PG tv_workspace_blobs + tv_project_assets + fake S3).
      const mediaBytes = Buffer.from('opentv-hero-video-frame-v1');
      const mediaSha = createHash('sha256').update(mediaBytes).digest('hex');
      const assetPId = randomUUID();
      const blobS3Key = `ws/${wsTeam}/blobs/${mediaSha}`;
      objects.set(blobS3Key, mediaBytes);
      await pool.query(
        `INSERT INTO tv_workspace_blobs(workspace_id, sha256, s3_key, size_bytes) VALUES($1,$2,$3,$4)`,
        [wsTeam, mediaSha, blobS3Key, mediaBytes.byteLength],
      );
      await pool.query(
        `INSERT INTO tv_project_assets(workspace_id, project_id, asset_id, blob_sha256) VALUES($1,$2,$3,$4)`,
        [wsTeam, projP.id, assetPId, mediaSha],
      );

      // 4. While P is 'team': ALL 5 team actors can read project, canvas, workspace assets, project assets, /sign, and direct file link!
      for (const actor of [ownerA, admin, editorB, viewer, frozenOwnerA]) {
        assert.equal((await req(actor, 'GET', '/projects')).status, 200);
        assert.equal((await req(actor, 'GET', `/projects/${projP.id}`)).status, 200);
        assert.equal((await req(actor, 'GET', `/projects/${projP.id}/canvases`)).status, 200);
        assert.equal((await req(actor, 'GET', `/projects/${projP.id}/canvases/${canvasP.id}`)).status, 200);
        const wsAssets = (await (await req(actor, 'GET', '/assets')).json()) as {
          assets: Array<{ assetId: string }>;
        };
        assert.ok(wsAssets.assets.some((a) => a.assetId === assetPId));
        assert.equal((await req(actor, 'GET', `/projects/${projP.id}/assets`)).status, 200);
        assert.equal(
          (await req(actor, 'POST', '/assets/sign', { projectId: projP.id, assetIds: [assetPId] })).status,
          200,
        );
        assert.equal((await req(actor, 'GET', `/assets/${projP.id}/${assetPId}/file`)).status, 302);
        const exportRes = await req(actor, 'GET', `/projects/${projP.id}/export`);
        assert.equal(exportRes.status, 200);
        assert.equal(exportRes.headers.get('content-type'), 'application/zip');
      }
      // While P is 'team': non-owner teammates & read-only actors cannot switch takes or trigger stitch on P (403).
      for (const nonWriter of [admin, editorB, viewer, frozenOwnerA]) {
        assert.equal(
          (await req(nonWriter, 'POST', `/projects/${projP.id}/nodes/n1/takes/0`, {})).status,
          403,
        );
        assert.equal(
          (await req(nonWriter, 'POST', `/projects/${projP.id}/canvases/${canvasP.id}/nodes/n1/takes/0`, {})).status,
          403,
        );
        assert.equal(
          (await req(nonWriter, 'POST', `/projects/${projP.id}/canvases/${canvasP.id}/stitch`, {})).status,
          403,
        );
      }
      // Outsider in another workspace sees NOTHING (404).
      assert.equal((await req(outsider, 'GET', `/projects/${projP.id}`)).status, 404);
      assert.equal((await req(outsider, 'GET', `/assets/${projP.id}/${assetPId}/file`)).status, 404);

      // 5. Mutations on A's shared project P: Admin, Editor B, Viewer, and Frozen Owner A are ALL blocked (403)!
      for (const denied of [admin, editorB, viewer, frozenOwnerA]) {
        assert.equal((await req(denied, 'PATCH', `/projects/${projP.id}`, { title: 'Hijack' })).status, 403);
        assert.equal((await req(denied, 'DELETE', `/projects/${projP.id}`)).status, 403);
        assert.equal((await req(denied, 'PATCH', `/projects/${projP.id}/visibility`, { visibility: 'private' })).status, 403);
        assert.equal((await req(denied, 'POST', `/projects/${projP.id}/canvases`, {})).status, 403);
        assert.equal(
          (await req(denied, 'PUT', `/projects/${projP.id}/canvases/${canvasP.id}`, { revision: canvasP.revision, graph: { x: 1 } })).status,
          403,
        );
        assert.equal(
          (await req(denied, 'PATCH', `/projects/${projP.id}/canvases/${canvasP.id}/positions`, { positions: { n1: { x: 1, y: 2 } } })).status,
          403,
        );
        assert.equal((await req(denied, 'POST', `/projects/${projP.id}/canvases/${canvasP.id}/duplicate`)).status, 403);
        assert.equal((await req(denied, 'DELETE', `/projects/${projP.id}/canvases/${canvasP.id}`)).status, 403);
        assert.equal(
          (await req(denied, 'POST', '/assets/uploads/init', { projectId: projP.id, sizeBytes: 100 })).status,
          403,
        );
        assert.equal(
          (await req(denied, 'DELETE', `/projects/${projP.id}/assets/${assetPId}`)).status,
          403,
        );
        // Review P1: from-template canvas creation into another member's project is also owner-only (403)!
        assert.equal(
          (await req(denied, 'POST', `/projects/${projP.id}/canvases/from-template`, { templateId: 'any-template' })).status,
          403,
        );
      }
      // Read-only viewer/frozenOwner cannot create a new project from template either (403 read_only).
      assert.equal(
        (await req(viewer, 'POST', '/projects/from-template', { templateId: 'any-template' })).status,
        403,
      );
      assert.equal(
        (await req(frozenOwnerA, 'POST', '/projects/from-template', { templateId: 'any-template' })).status,
        403,
      );

      // 6. Cross-project asset copy while P is 'team':
      //    - B can copy A's shared asset into B's own project Q (201),
      //    - B cannot copy into A's project P (404),
      //    - Read-only viewer/frozenOwner cannot copy (403).
      const copyOk = await req(editorB, 'POST', `/projects/${projQ.id}/assets/copy`, {
        sourceProjectId: projP.id,
        assetId: assetPId,
      });
      assert.equal(copyOk.status, 201);
      const copiedAssetId = ((await copyOk.json()) as { assetId: string }).assetId;
      assert.equal(
        (await req(editorB, 'POST', `/projects/${projP.id}/assets/copy`, { sourceProjectId: projQ.id, assetId: copiedAssetId })).status,
        404,
      );
      assert.equal(
        (await req(viewer, 'POST', `/projects/${projQ.id}/assets/copy`, { sourceProjectId: projP.id, assetId: assetPId })).status,
        403,
      );
      // Clean up copied asset in Q so only P references mediaSha for the private-blob dedup test below.
      assert.equal((await req(editorB, 'DELETE', `/projects/${projQ.id}/assets/${copiedAssetId}`)).status, 204);

      // 7. Pilot / MCP credential lifecycle (Review #07):
      const secretA = 'sess-secret-a-' + randomUUID();
      const secretB = 'sess-secret-b-' + randomUUID();
      await pool.query(
        `INSERT INTO tv_auth_sessions(session_sha256, auth_user_id, app_user_id, workspace_id, expires_at)
         VALUES($1,'auth-a','u-a',$3,now()+interval '1 hour'),
               ($2,'auth-b','u-b',$3,now()+interval '1 hour')`,
        [digest(secretA), digest(secretB), wsTeam],
      );
      // Non-owner B CANNOT issue write Pilot credential for A's project P (403), CAN issue read-only credential while P is 'team'.
      assert.equal(
        (await req(editorB, 'POST', `/pilot/issue/${projP.id}`, { write: true }, secretB)).status,
        403,
      );
      const bReadCredRes = await req(editorB, 'POST', `/pilot/issue/${projP.id}`, { write: false }, secretB);
      assert.equal(bReadCredRes.status, 201);
      const { credentialId: bCredId } = (await bReadCredRes.json()) as { credentialId: string };
      // While P is 'team', B's read-only Pilot credential works (writable=false).
      const bUseBefore = await req(editorB, 'POST', `/pilot/use/${bCredId}`, undefined, secretB);
      assert.equal(bUseBefore.status, 200);
      assert.equal(((await bUseBefore.json()) as { writable: boolean }).writable, false);

      // Owner A issues write Pilot credential on P and verifies fenceCredential passes while writable & fails when read-only.
      const aWriteCredRes = await req(ownerA, 'POST', `/pilot/issue/${projP.id}`, { write: true }, secretA);
      assert.equal(aWriteCredRes.status, 201);
      const { credentialId: aCredId } = (await aWriteCredRes.json()) as { credentialId: string };
      const aUse = await req(ownerA, 'POST', `/pilot/use/${aCredId}`, undefined, secretA);
      assert.equal(aUse.status, 200);
      assert.equal(((await aUse.json()) as { writable: boolean }).writable, true);

      // Simulate an in-flight upload session for B targeting P before A flips P to private (Review #07).
      const inflightUploadId = randomUUID();
      const inflightKey = `ws/${wsTeam}/uploads/${inflightUploadId}`;
      const inflightBytes = Buffer.from('mid-upload-bytes');
      objects.set(inflightKey, inflightBytes);
      await pool.query(
        `INSERT INTO tv_upload_sessions(workspace_id, upload_id, project_id, member_id, size_bytes, multipart_id, expires_at)
         VALUES($1,$2,$3,$4,$5,'mp-1',now()+interval '1 hour')`,
        [wsTeam, inflightUploadId, projP.id, editorB.memberId, inflightBytes.byteLength],
      );

      // 8. Owner A flips P to 'private' with conditional expectedVisibility check (stale -> 409, valid -> 200).
      assert.equal(
        (await req(ownerA, 'PATCH', `/projects/${projP.id}/visibility`, { visibility: 'private', expectedVisibility: 'private' })).status,
        409,
      );
      const flipPriv = await req(ownerA, 'PATCH', `/projects/${projP.id}/visibility`, {
        visibility: 'private',
        expectedVisibility: 'team',
      });
      assert.equal(flipPriv.status, 200);

      // 9. Post-private Torture Matrix (Review #07):
      //    - B & Admin lose list, detail, canvases, workspace asset list, project asset list, /sign, direct file URL, asset copy;
      //    - B's mid-upload commit is IMMEDIATELY rejected (404);
      //    - B's CAS sha256 dedup init on A's private blob falls back to deduplicated: false;
      //    - B's ALREADY-ISSUED Pilot credential is IMMEDIATELY rejected (403 CREDENTIAL_REVOKED)!
      for (const teammate of [admin, editorB, viewer]) {
        const listProj = (await (await req(teammate, 'GET', '/projects')).json()) as {
          projects: Array<{ id: string }>;
        };
        assert.equal(listProj.projects.some((p) => p.id === projP.id), false);
        assert.equal((await req(teammate, 'GET', `/projects/${projP.id}`)).status, 404);
        assert.equal((await req(teammate, 'GET', `/projects/${projP.id}/canvases`)).status, 404);
        assert.equal(
          (await req(teammate, 'POST', `/projects/${projP.id}/canvases/from-template`, { templateId: 'any-template' })).status,
          teammate.writable ? 404 : 403,
        );
        const listA = (await (await req(teammate, 'GET', '/assets')).json()) as {
          assets: Array<{ assetId: string }>;
        };
        assert.equal(listA.assets.some((a) => a.assetId === assetPId), false);
        assert.equal((await req(teammate, 'GET', `/projects/${projP.id}/assets`)).status, 404);
        assert.equal(
          (await req(teammate, 'POST', '/assets/sign', { projectId: projP.id, assetIds: [assetPId] })).status,
          404,
        );
        assert.equal((await req(teammate, 'GET', `/assets/${projP.id}/${assetPId}/file`)).status, 404);
        assert.equal((await req(teammate, 'GET', `/projects/${projP.id}/export`)).status, 404);
        assert.equal((await req(teammate, 'POST', `/projects/${projP.id}/export`, { mode: 'full' })).status, 404);
        assert.equal(
          (await req(teammate, 'POST', `/projects/${projP.id}/nodes/n1/takes/0`, {})).status,
          teammate.writable ? 404 : 403,
        );
        assert.equal(
          (await req(teammate, 'POST', `/projects/${projP.id}/canvases/${canvasP.id}/nodes/n1/takes/0`, {})).status,
          teammate.writable ? 404 : 403,
        );
        assert.equal(
          (await req(teammate, 'POST', `/projects/${projP.id}/canvases/${canvasP.id}/stitch`, {})).status,
          teammate.writable ? 404 : 403,
        );
        assert.equal(
          (await req(teammate, 'GET', `/projects/${projP.id}/canvases/${canvasP.id}/stitch/${randomUUID()}`)).status,
          404,
        );
      }

      // Copy from now-private P into B's Q fails 404:
      assert.equal(
        (await req(editorB, 'POST', `/projects/${projQ.id}/assets/copy`, { sourceProjectId: projP.id, assetId: assetPId })).status,
        404,
      );

      // Mid-upload commit by B targeting now-private P is IMMEDIATELY rejected (404)!
      const commitRes = await req(editorB, 'POST', `/assets/uploads/${inflightUploadId}/commit`, {
        parts: [{ partNumber: 1, etag: `"${'a'.repeat(32)}"` }],
      });
      assert.equal(commitRes.status, 404);

      // CAS dedup on uploads/init by B using A's private blob sha256 into B's own project Q must NOT deduplicate!
      const dedupInitRes = await req(editorB, 'POST', '/assets/uploads/init', {
        projectId: projQ.id,
        sizeBytes: mediaBytes.byteLength,
        sha256: mediaSha,
      });
      assert.equal(dedupInitRes.status, 201);
      const dedupInit = (await dedupInitRes.json()) as { deduplicated: boolean };
      assert.equal(dedupInit.deduplicated, false, 'B must NOT deduplicate against A private project blob');

      // Already-issued Pilot credential for B is IMMEDIATELY revoked when P turns private!
      const bUseAfter = await req(editorB, 'POST', `/pilot/use/${bCredId}`, undefined, secretB);
      assert.equal(bUseAfter.status, 403);
      assert.equal(((await bUseAfter.json()) as { error: string }).error, 'CREDENTIAL_REVOKED');

      // fenceCredential rejects read-only actor even with valid credentialId.
      const pgClient = await pool.connect();
      try {
        await assert.rejects(
          fenceCredential(pgClient, {
            ...frozenOwnerA,
            projectId: projP.id,
            credentialId: aCredId,
            credentialRevision: '1',
            authUserId: 'auth-a',
            sessionHash: digest(secretA),
          }),
          (err: unknown) => err instanceof Denied && err.status === 403,
        );
      } finally {
        pgClient.release();
      }
    } finally {
      await pool.end();
    }
  },
);
