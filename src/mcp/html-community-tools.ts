import {
  HTML_COMMUNITY_CATEGORIES,
  type HtmlCommunityCategory,
} from '../../shared/html-community.ts';
import type { AuthContext, PatScope } from '../contracts/auth.ts';
import { CloudError } from '../contracts/errors.ts';
import { HtmlCommunityError, type HtmlCommunityService } from '../services/html-community/service.ts';
import type { HtmlCloudViewer } from '../services/html-community/ports.ts';

type Args = Record<string, unknown>;

function viewerFromAuth(auth: AuthContext): HtmlCloudViewer {
  const userId = auth.appUserId ?? auth.userId;
  const displayName = auth.displayName ?? auth.email?.split('@')[0] ?? 'Creator';
  const handle =
    (auth.email ?? displayName)
      .split('@')[0]
      .toLowerCase()
      .replace(/[^a-z0-9._-]/g, '')
      .slice(0, 32) || 'creator';
  return {
    userId,
    displayName,
    handle,
    email: auth.email ?? null,
    plan: null,
    avatarUrl: null,
    signedIn: Boolean(userId),
  };
}

function mapHtmlCommunityError(err: unknown): never {
  if (err instanceof HtmlCommunityError) {
    throw new CloudError(
      err.status === 401
        ? 'UNAUTHORIZED'
        : err.status === 402
          ? 'QUOTA_EXCEEDED'
          : err.status === 403
            ? 'FORBIDDEN'
            : err.status === 404
              ? 'NOT_FOUND'
              : 'INVALID_ARGUMENT',
      err.message,
      { status: err.status, applied: false, details: { legacyCode: err.code, ...err.details } },
    );
  }
  throw err;
}

function asCategory(value: unknown): HtmlCommunityCategory | undefined {
  return typeof value === 'string' && (HTML_COMMUNITY_CATEGORIES as readonly string[]).includes(value)
    ? (value as HtmlCommunityCategory)
    : undefined;
}

/**
 * Handles `opendesign_catalog(kind="html_community", action="search"|"list"|"get")`.
 * Strictly read-only public OpenDesign Explore discovery.
 */
export async function dispatchHtmlCommunityCatalog(
  auth: AuthContext,
  service: HtmlCommunityService,
  args: Args,
): Promise<Args> {
  const viewer = viewerFromAuth(auth);
  const action = String(args.action ?? 'search');
  try {
    if (action === 'get') {
      const id = typeof args.id === 'string' ? args.id.trim() : '';
      if (!id) {
        throw new CloudError('INVALID_ARGUMENT', 'id is required for html_community get.', { status: 400, applied: false });
      }
      const detail = await service.getItem(viewer, id);
      return { kind: 'html_community', ...detail };
    }

    const category = asCategory(args.category) ?? 'all';
    const limit = typeof args.limit === 'number' && Number.isFinite(args.limit) ? Math.min(60, Math.max(1, args.limit)) : 12;
    const feed = await service.getFeed(viewer, {
      category,
      query: typeof args.query === 'string' ? args.query : undefined,
      limit,
      cursor: typeof args.cursor === 'string' ? args.cursor : null,
    });
    return {
      kind: 'html_community',
      total: feed.total,
      nextCursor: feed.nextCursor,
      items: feed.items,
      hotTopics: feed.hotTopics,
    };
  } catch (err) {
    return mapHtmlCommunityError(err);
  }
}

/**
 * Handles `opendesign_publish(target="cloud_web", params={targetKind:"html", ...})`
 * and `opendesign_publish(target="html_community", action="list"|"status")`.
 * Note: moderation/review is NEVER exposed on MCP; it lives exclusively on internal CMS endpoints.
 */
export async function dispatchHtmlCommunityPublish(
  auth: AuthContext,
  service: HtmlCommunityService,
  args: Args,
): Promise<Args> {
  const viewer = viewerFromAuth(auth);
  const target = String(args.target ?? '');
  const params = (args.params && typeof args.params === 'object' && !Array.isArray(args.params)
    ? args.params
    : {}) as Args;
  const action = String(args.action ?? params.action ?? 'list');
  if (['publish', 'deploy', 'unpublish', 'submit', 'withdraw'].includes(action)) {
    throw new CloudError(
      'FORBIDDEN',
      'Confirm changes to HTML publications in Studio.',
      { status: 403, applied: false, details: { legacyCode: 'CLOUD_PUBLISH_REQUIRES_STUDIO_APPROVAL' } },
    );
  }

  try {
    if (target === 'cloud_web') {
      if (action === 'status' || action === 'deploy_status' || action === 'list') {
        const profile = await service.getProfile(viewer);
        return {
          target: 'cloud_web',
          targetKind: 'html',
          publications: profile.publications,
          metrics: profile.metrics,
        };
      }

      throw new CloudError(
        'INVALID_ARGUMENT',
        `Unsupported HTML cloud_web action "${action}". Use "status" or "list".`,
        { status: 400, applied: false },
      );
    }

    // target === 'html_community'
    if (action === 'list' || action === 'status') {
      const profile = await service.getProfile(viewer);
      const submissionId = typeof params.submissionId === 'string' ? params.submissionId.trim() : '';
      if (submissionId) {
        const match = profile.publications.find((p) => p.id === submissionId || p.slug === submissionId) ?? null;
        if (!match) {
          throw new CloudError('NOT_FOUND', `Submission "${submissionId}" not found.`, { status: 404, applied: false });
        }
        return { target: 'html_community', submission: match };
      }
      return {
        target: 'html_community',
        profile: profile.profile,
        metrics: profile.metrics,
        publications: profile.publications,
      };
    }

    throw new CloudError(
      'INVALID_ARGUMENT',
      `Unsupported html_community action "${action}". Allowed actions: list, status.`,
      { status: 400, applied: false },
    );
  } catch (err) {
    return mapHtmlCommunityError(err);
  }
}

export function isHtmlCommunityPublishCall(name: string, argsObj: Args): boolean {
  if (name !== 'opendesign_publish') return false;
  if (argsObj.target === 'html_community') return true;
  if (argsObj.target !== 'cloud_web') return false;
  const paramsObj = argsObj.params && typeof argsObj.params === 'object' && !Array.isArray(argsObj.params)
    ? (argsObj.params as Args)
    : null;
  return paramsObj?.targetKind === 'html';
}

export async function runHtmlCommunityPublishCall(opts: {
  auth: AuthContext;
  service: HtmlCommunityService | undefined;
  argsObj: Args;
  requireScopes: (auth: AuthContext, scopes: PatScope[]) => void;
}): Promise<Args> {
  if (!opts.service) {
    throw new CloudError('SERVICE_UNAVAILABLE', 'OpenDesign Explore service is unavailable.', { status: 503, applied: false });
  }
  opts.requireScopes(opts.auth, ['projects:read']);
  return dispatchHtmlCommunityPublish(opts.auth, opts.service, opts.argsObj);
}
