import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { it } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { AuthContext } from '../../src/contracts/auth.ts';
import { createDbHandle } from '../../src/db/client.ts';
import { runMigrations } from '../../src/db/migrate.ts';
import { buildProjectZip } from '../../src/services/archive-zip.ts';
import { ProjectArchiveService } from '../../src/services/project-archive-service.ts';
import { WorkspaceService } from '../../src/services/workspace-service.ts';

const { env: testEnv } = await import('node:process');
const connectionString = testEnv.OPENMOTION_TEST_DATABASE_URL;
const requestId = 'x'.repeat(100);
const projects = ['A', 'B'].map(title => ({ title, folder: title }));
const zipBytes = buildProjectZip(new Map([
  ['openmotion-projects.json', Buffer.from(JSON.stringify({ projects }))],
  ['A/index.html', Buffer.from('<html>A</html>')],
  ['B/index.html', Buffer.from('<html>B</html>')],
]));

function importer(workspaceId: string, userId: string) {
  const handle = createDbHandle({ connectionString: connectionString! });
  const auth: AuthContext = { workspaceId, userId, role: 'editor', authMode: 'oidc',
    authMethod: 'session_cookie', scopes: ['projects:write'] };
  const deps = { db: handle.db, storage: { putBlobIfAbsent: async () => ({ uploaded: true }) }, files: {} };
  const workspace = new WorkspaceService(deps as unknown as ConstructorParameters<typeof WorkspaceService>[0]);
  const archive = new ProjectArchiveService({ ...deps, workspace } as unknown as ConstructorParameters<typeof ProjectArchiveService>[0]);
  const run = (actor = auth) => archive.importProjects(actor, { requestId, zipBytes });
  return { ...handle, auth, workspace, run };
}

const hidden = { status: 404, code: 'PROJECT_NOT_FOUND' };
const conflict = { status: 409, code: 'REQUEST_ID_CONFLICT' };
const [, , mode, workspaceId, userId] = process.argv;
if (mode === 'kill-after-commit' || mode === 'competing-retry') {
  const { workspace, run, close } = importer(workspaceId, userId);
  if (mode === 'kill-after-commit') {
    const create = workspace.createProject.bind(workspace);
    workspace.createProject = async (...args) => {
      await create(...args);
      process.kill(process.pid, 'SIGKILL');
      throw new Error('Expected immediate termination');
    };
    await run();
  } else {
    await assert.rejects(run(), conflict);
  }
  await close();
} else {
  it('resumes a committed project only for the original editor and excludes a competing retry',
    { skip: !connectionString }, async () => {
      await runMigrations({ connectionString });
      const id = randomUUID();
      const { auth, workspace, run, pool, close } = importer(id, randomUUID());
      const other = { ...auth, userId: randomUUID() };
      const child = (action: string) => spawnSync(process.execPath,
        [fileURLToPath(import.meta.url), action, id, auth.userId], { encoding: 'utf8', timeout: 30000 });
      try {
        for (const actor of [auth, other]) {
          await pool.query('INSERT INTO users(id,oidc_sub,display_name) VALUES ($1,$2,$2)', [actor.userId, actor.userId]);
        }
        await pool.query('INSERT INTO workspaces(id,slug,name,owner_user_id) VALUES ($1,$2,$2,$3)', [id, id, auth.userId]);
        await pool.query('INSERT INTO workspace_members(workspace_id,user_id) VALUES ($1,$2), ($1,$3)', [id, auth.userId, other.userId]);
        const receipt = async () => (await pool.query(
          "SELECT response_payload FROM idempotency_receipts WHERE workspace_id=$1 AND scope='archive:import'", [id],
        )).rows[0].response_payload;
        const killed = child('kill-after-commit');
        assert.equal(killed.signal, 'SIGKILL', killed.stderr);
        assert.deepEqual(await receipt(), { ownerUserId: auth.userId, imported: [] });
        await assert.rejects(run(), conflict);
        await pool.query("UPDATE idempotency_receipts SET updated_at=now()-interval '6 minutes' WHERE workspace_id=$1 AND scope='archive:import'", [id]);
        await assert.rejects(run(other), hidden);
        const create = workspace.createProject.bind(workspace);
        workspace.createProject = async (ctx, input) => {
          if (input?.title === 'B') {
            await assert.rejects(run(other), hidden);
            const competing = child('competing-retry');
            assert.equal(competing.status, 0, competing.stderr);
          }
          return create(ctx, input);
        };
        const result = await run();
        assert.deepEqual(result.imported.map(entry => entry.title), ['A', 'B']);
        await assert.rejects(run(other), hidden);
        assert.equal((await run()).replayed, true);
        assert.equal((await receipt()).ownerUserId, auth.userId);
        // Completed receipts from the previous release remain replayable only by their recorded owner.
        const zipSha = createHash('sha256').update(zipBytes).digest('hex');
        const legacy = createHash('sha256').update(JSON.stringify({ zipSha, bytes: zipBytes.length })).digest('hex');
        await pool.query("UPDATE idempotency_receipts SET input_hash=$2 WHERE workspace_id=$1 AND scope='archive:import'", [id, legacy]);
        await assert.rejects(run(other), hidden);
        assert.equal((await run()).replayed, true);
        const actual = await pool.query('SELECT title, owner_user_id FROM projects WHERE workspace_id=$1 ORDER BY title', [id]);
        assert.deepEqual(actual.rows, projects.map(({ title }) => ({ title, owner_user_id: auth.userId })));
      } finally {
        await pool.query('DELETE FROM workspaces WHERE id=$1', [id]);
        await pool.query('DELETE FROM users WHERE id IN ($1, $2)', [auth.userId, other.userId]);
        await close();
      }
    });
}
