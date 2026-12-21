import { standaloneApiPrefix } from '../../../../../packages/opentv-shared/api-prefix.ts';
import { createHash } from 'node:crypto';
import type { WorkspaceActor } from '../../../../../packages/opentv-shared/cloud-contracts.ts';
import { mapStatusToFailureCode, type CloudMonitor } from '../metrics.ts';

export const digest = (value: string) => createHash('sha256').update(value).digest('hex');
export type Attribution = Pick<WorkspaceActor, 'workspaceId' | 'memberId' | 'role'>;
export type AmrMediaModality = 'video' | 'image' | 'audio' | 'text';
const videoPath = standaloneApiPrefix + '/v1/media/videos/tasks';
const imageGenPath = standaloneApiPrefix + '/v1/media/images/generations';
const imageTaskPath = standaloneApiPrefix + '/v1/media/images/tasks';
const audioSpeechPath = standaloneApiPrefix + '/v1/media/audio/speech';
const audioMusicPath = standaloneApiPrefix + '/v1/media/audio/music';
const audioTaskPath = standaloneApiPrefix + '/v1/media/audio/tasks';
const chatCompletionsPath = '/v1/chat/completions';

export function amr(
  env: NodeJS.ProcessEnv,
  request = fetch,
  monitor?: Pick<CloudMonitor, 'recordMultimodal'>,
) {
  const base = new URL(env.AMR_API_INTERNAL_URL ?? '');
  const linkBase = env.AMR_LINK_INTERNAL_URL ? new URL(env.AMR_LINK_INTERNAL_URL) : base;
  const token = env.AMR_INTERNAL_TOKEN;
  if (
    !['https:', 'http:'].includes(base.protocol)
    || base.href !== base.origin + '/'
    || !['https:', 'http:'].includes(linkBase.protocol)
    || linkBase.href !== linkBase.origin + '/'
    || !token?.trim()
  ) {
    throw new Error('Invalid AMR configuration');
  }

  function video(actor: Attribution, path: string, key?: string, body?: string, origin: URL = base) {
    return request(new URL(path, origin), {
      method: body ? 'POST' : 'GET', body, redirect: 'error', signal: AbortSignal.timeout(15000),
      headers: {
        'x-internal-token': token!,
        'x-workspace-team-id': actor.workspaceId,
        'x-workspace-member-id': actor.memberId,
        'x-workspace-role': actor.role,
        ...(key && { 'Idempotency-Key': key }),
        ...(body && { 'Content-Type': 'application/json' }),
      },
    });
  }

  function parseWorkspace(data: any, expectedWorkspaceId?: string): WorkspaceActor | null {
    const ws = data?.workspace;
    if (!ws || typeof ws.workspaceId !== 'string' || !ws.workspaceId.trim()) return null;
    if (expectedWorkspaceId && ws.workspaceId !== expectedWorkspaceId) return null;
    if (![data.appUserId, ws.workspaceMemberId, ws.role].every(v => typeof v === 'string' && v.trim()) ||
        !['active', 'billing_past_due', 'locked'].includes(ws.lifecycleState)) return null;
    return {
      workspaceId: ws.workspaceId,
      appUserId: data.appUserId,
      memberId: ws.workspaceMemberId,
      role: ws.role,
      writable: ws.lifecycleState !== 'locked' && ws.effectiveWriteAccess === 'writable',
    };
  }

  async function fetchIdentity(authUserId: string, workspaceId?: string) {
    if (!/^[\w-]+$/.test(authUserId)) return null;
    if (workspaceId !== undefined && !/^[\w-]+$/.test(workspaceId)) return null;
    const url = new URL(standaloneApiPrefix + '/internal/identity/' + authUserId, base);
    if (workspaceId) url.searchParams.set('workspaceId', workspaceId);
    const response = await request(url, {
      headers: { 'x-internal-token': token! }, redirect: 'error', signal: AbortSignal.timeout(5000),
    });
    if (!response.ok) {
      await response.body?.cancel();
      return null;
    }
    const data = await response.json();
    if (data?.active !== true || data.status !== 'active' || data.accessRevokedAt != null ||
        data.authUserId !== authUserId || typeof data.appUserId !== 'string' || !data.appUserId.trim()) {
      return null;
    }
    return data;
  }

  return {
    async identity(authUserId: string, workspaceId?: string): Promise<{ appUserId: string; actor: WorkspaceActor | null } | null> {
      const data = await fetchIdentity(authUserId, workspaceId);
      if (!data) return null;
      return { appUserId: data.appUserId, actor: parseWorkspace(data, workspaceId) };
    },
    async membership(authUserId: string, workspaceId: string): Promise<WorkspaceActor | null> {
      const data = await fetchIdentity(authUserId, workspaceId);
      return data ? parseWorkspace(data, workspaceId) : null;
    },
    async submit(actor: Attribution, key: string, body: string, modality: AmrMediaModality = 'video') {
      let targetPath = videoPath;
      let targetOrigin = base;
      if (modality === 'image') {
        targetPath = imageGenPath;
      } else if (modality === 'text') {
        targetPath = chatCompletionsPath;
        targetOrigin = linkBase;
      } else if (modality === 'audio') {
        let isSpeech = true;
        try {
          const parsed = JSON.parse(body) as Record<string, unknown>;
          if (!parsed.voice && parsed.parameters && typeof (parsed.parameters as Record<string, unknown>).prompt === 'string') {
            isSpeech = false;
          }
        } catch {
          // default speech
        }
        targetPath = isSpeech ? audioSpeechPath : audioMusicPath;
      }
      try {
        const response = await video(actor, targetPath, key, body, targetOrigin);
        if (!response.ok) {
          monitor?.recordMultimodal({
            modality,
            outcome: 'error',
            failureCode: mapStatusToFailureCode(response.status),
          });
          return response;
        }
        const contentType = (response.headers.get('content-type') ?? '').toLowerCase();
        const isBinaryAudio =
          modality === 'audio' && (contentType.startsWith('audio/') || contentType.includes('octet-stream'));
        if (isBinaryAudio) {
          monitor?.recordMultimodal({ modality, outcome: 'ok', failureCode: 'none' });
          return response;
        }
        let validPayload = false;
        try {
          const parsed = (await response.clone().json()) as Record<string, unknown> | null;
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            if (modality === 'text') {
              const firstChoice = Array.isArray(parsed.choices)
                ? (parsed.choices[0] as { message?: { content?: unknown } } | undefined)
                : undefined;
              const content = firstChoice?.message?.content;
              validPayload = typeof content === 'string' || Array.isArray(content);
            } else {
              const taskId = typeof parsed.task_id === 'string' ? parsed.task_id.trim() : '';
              const hasTaskId = taskId.length > 0 && taskId !== '.' && taskId !== '..';
              const items = Array.isArray(parsed.assets)
                ? parsed.assets
                : Array.isArray(parsed.data)
                  ? parsed.data
                  : [];
              const firstAsset = items[0] as { url?: unknown; b64_json?: unknown } | undefined;
              const hasConsumableAsset = Boolean(
                firstAsset &&
                  typeof firstAsset === 'object' &&
                  ((typeof firstAsset.url === 'string' && firstAsset.url.trim().length > 0) ||
                    (typeof firstAsset.b64_json === 'string' && firstAsset.b64_json.trim().length > 0)),
              );
              validPayload = hasTaskId || hasConsumableAsset;
            }
          }
        } catch {
          validPayload = false;
        }
        monitor?.recordMultimodal({
          modality,
          outcome: validPayload ? 'ok' : 'error',
          failureCode: validPayload ? 'none' : 'upstream_error',
        });
        return response;
      } catch (error) {
        const isTimeout = error instanceof Error && error.name === 'TimeoutError';
        monitor?.recordMultimodal({
          modality,
          outcome: 'error',
          failureCode: isTimeout ? 'timeout' : 'upstream_error',
        });
        throw error;
      }
    },
    receipt(actor: Attribution, key: string, fingerprint: string, modality: AmrMediaModality = 'video') {
      if (!/^[a-f0-9]{64}$/.test(fingerprint)) throw new Error('Invalid fingerprint');
      const basePath = modality === 'image' ? imageTaskPath : modality === 'audio' ? audioTaskPath : videoPath;
      return video(actor, basePath + '?fingerprint=' + fingerprint, key);
    },
    inspect(actor: Attribution, taskId: string, modality: AmrMediaModality = 'video') {
      const basePath = modality === 'image' ? imageTaskPath : modality === 'audio' ? audioTaskPath : videoPath;
      return video(actor, basePath + '/' + encodeURIComponent(taskId));
    },
    async pilot(actor: WorkspaceActor) {
      const secret = env.OPENTV_PILOT_SERVICE_TOKEN;
      if (!secret || secret.length < 32 || secret === token || secret === env.OPENDESIGN_PILOT_SERVICE_TOKEN) {
        throw new Error('Dedicated Pilot credential required');
      }
      const response = await request(new URL(standaloneApiPrefix + '/internal/pilot/authorizations', base), {
        method: 'POST', signal: AbortSignal.timeout(5000), redirect: 'error',
        headers: { 'x-opentv-pilot-service-token': secret, 'Content-Type': 'application/json' },
        body: JSON.stringify({ actor: actor.appUserId, workspace: actor.workspaceId }),
      });
      if (!response.ok) throw new Error('Pilot authorization rejected');
      const grant = await response.json();
      if (!grant.id?.startsWith('otv_') || grant.actor !== actor.appUserId || grant.workspace !== actor.workspaceId) {
        throw new Error('Invalid Pilot issuer or scope');
      }
      return grant;
    },
  };
}
export type Amr = ReturnType<typeof amr>;
