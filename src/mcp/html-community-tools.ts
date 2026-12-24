import {
  HTML_COMMUNITY_CATEGORIES,
  type HtmlCommunityCategory,
  type HtmlCommunityVisibility,
} from '../../shared/html-community.ts';
import { HTML_COMMUNITY_VISIBILITIES } from '../services/html-community/helpers.ts';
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

function asVisibility(value: unknown): HtmlCommunityVisibility | undefined {
  return typeof value === 'string' && (HTML_COMMUNITY_VISIBILITIES as readonly string[]).includes(value)
    ? (value as HtmlCommunityVisibility)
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
 * and `opendesign_publish(target="html_community", action="list"|"status"|"submit"|"withdraw")`.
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

      if (action === 'publish' || action === 'deploy') {
        const files = Array.isArray(params.files)
          ? params.files
              .filter((f): f is Record<string, unknown> => Boolean(f && typeof f === 'object'))
              .map((f) => ({
                path: String(f.path ?? ''),
                ...(typeof f.contentBase64 === 'string' ? { contentBase64: f.contentBase64 } : {}),
                ...(typeof f.text === 'string' ? { text: f.text } : {}),
              }))
          : undefined;
        const deployed = await service.uploadAndDeploy(viewer, {
          submissionId: typeof params.submissionId === 'string' ? params.submissionId : undefined,
          title: typeof params.title === 'string' ? params.title : undefined,
          description: typeof params.description === 'string' ? params.description : undefined,
          category: asCategory(params.category),
          tags: Array.isArray(params.tags) ? params.tags.map(String) : undefined,
          visibility: asVisibility(params.visibility),
          publishToCommunity: typeof params.publishToCommunity === 'boolean' ? params.publishToCommunity : false,
          showShareShell: typeof params.showShareShell === 'boolean' ? params.showShareShell : false,
          allowRemix: typeof params.allowRemix === 'boolean' ? params.allowRemix : true,
          entryPath: typeof params.entryPath === 'string' ? params.entryPath : undefined,
          htmlContent: typeof params.htmlContent === 'string' ? params.htmlContent : undefined,
          zipBase64: typeof params.zipBase64 === 'string' ? params.zipBase64 : undefined,
          files,
        });
        return {
          target: 'cloud_web',
          targetKind: 'html',
          url: deployed.submission.shareUrl,
          previewUrl: deployed.submission.previewUrl,
          submission: deployed.submission,
          optimization: deployed.optimization,
        };
      }

      throw new CloudError(
        'INVALID_ARGUMENT',
        `Unsupported HTML cloud_web action "${action}". Use "publish", "status", or "list".`,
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

    if (action === 'submit') {
      const result = await service.createSubmission(viewer, {
        submissionId: typeof params.submissionId === 'string' ? params.submissionId : undefined,
        title: typeof params.title === 'string' ? params.title : undefined,
        description: typeof params.description === 'string' ? params.description : undefined,
        category: asCategory(params.category),
        tags: Array.isArray(params.tags) ? params.tags.map(String) : undefined,
        shareUrl: typeof params.shareUrl === 'string' ? params.shareUrl : undefined,
        previewUrl: typeof params.previewUrl === 'string' ? params.previewUrl : undefined,
        visibility: asVisibility(params.visibility) ?? 'public',
        showShareShell: typeof params.showShareShell === 'boolean' ? params.showShareShell : undefined,
        allowRemix: typeof params.allowRemix === 'boolean' ? params.allowRemix : undefined,
      });
      return { target: 'html_community', ...result };
    }

    if (action === 'withdraw') {
      const submissionId = typeof params.submissionId === 'string' ? params.submissionId.trim() : '';
      if (!submissionId) {
        throw new CloudError('INVALID_ARGUMENT', 'params.submissionId is required for withdraw.', { status: 400, applied: false });
      }
      return { target: 'html_community', ...(await service.withdrawSubmission(viewer, submissionId)) };
    }

    throw new CloudError(
      'INVALID_ARGUMENT',
      `Unsupported html_community action "${action}". Allowed actions: list, status, submit, withdraw.`,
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
  const action = String(opts.argsObj.action ?? (opts.argsObj.target === 'cloud_web' ? 'publish' : ''));
  const readOnly = action === 'list' || action === 'status' || (opts.argsObj.target === 'cloud_web' && action === 'deploy_status');
  opts.requireScopes(opts.auth, [readOnly ? 'projects:read' : 'projects:write']);
  return dispatchHtmlCommunityPublish(opts.auth, opts.service, opts.argsObj);
}
