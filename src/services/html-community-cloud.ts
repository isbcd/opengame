import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { loadSeededHtmlCommunityCatalog } from '../../gateway/html-community-catalog.ts';
import {
  HTML_COMMUNITY_REACTIONS,
  HTML_PROFILE_COVER_PRESETS,
  inferHtmlCategoryFromMetadata,
  isVisibleInPublicHtmlCommunity,
  normalizeHtmlCategory,
  normalizeHtmlTags,
  type HtmlCommentAnchor,
  type HtmlCommunityCategory,
  type HtmlCommunityComment,
  type HtmlCommunityFeedResponse,
  type HtmlCommunityItem,
  type HtmlCommunityReactionId,
  type HtmlCommunitySortMode,
  type HtmlCommunityStats,
  type HtmlCommunityVisibility,
  type HtmlProfileCoverPreset,
  type HtmlUserEngagementAction,
  type HtmlUserEngagementEvent,
  type HtmlUserFollows,
  type HtmlUserProfile,
  type HtmlUserProfileResponse,
} from '../../shared/html-community.ts';
import {
  computeHotHtmlItems,
  computeHotHtmlTopics,
  computeSuggestedAuthors,
  rankHtmlCommunityFeed,
} from '../../shared/html-community-ranking.ts';
import type { HtmlCommunityCloudStore, HtmlStatsDelta } from './html-community-store.ts';

export type { HtmlCommunityCloudStore, HtmlStatsDelta };

export type HtmlCloudViewer = {
  userId: string | null;
  displayName: string;
  handle: string;
  email?: string | null;
  plan?: string | null;
  avatarUrl?: string | null;
  signedIn: boolean;
};

const STATEFUL_TOGGLE_ACTIONS = new Set<HtmlUserEngagementAction>([
  'like',
  'bookmark',
  'reaction',
  'not_interested',
]);

const ALLOWED_PROFILE_MEDIA_MIMES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);
const MAX_PROFILE_MEDIA_BYTES = 4 * 1024 * 1024;

function emptyStats(): HtmlCommunityStats {
  return { views: 0, plays: 0, likes: 0, remixes: 0, comments: 0, shares: 0, reactions: {} };
}

function safeSlug(raw: string): string {
  const cleaned = raw
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64);
  return cleaned || `html-${randomUUID().slice(0, 8)}`;
}

function canViewItem(item: HtmlCommunityItem, viewer: HtmlCloudViewer): boolean {
  if (viewer.userId && item.authorId === viewer.userId) return true;
  return isVisibleInPublicHtmlCommunity(item);
}

function defaultProfile(viewer: HtmlCloudViewer): HtmlUserProfile {
  const viewerId = viewer.userId ?? 'guest';
  return {
    viewerId,
    displayName: viewer.displayName || 'Creator',
    handle: viewer.handle || 'creator',
    bio: '',
    avatarUrl: viewer.avatarUrl ?? null,
    coverUrl: null,
    coverPreset: 'aurora',
    website: null,
    follows: { categories: [], topics: [], authors: [] },
    likedIds: [],
    bookmarkedIds: [],
    notInterestedIds: [],
    reactions: {},
    engagements: [],
    updatedAt: Date.now(),
  };
}

function mergeStats(base: HtmlCommunityStats, persisted?: HtmlCommunityStats | null): HtmlCommunityStats {
  if (!persisted) return base;
  const reactions: Record<string, number> = { ...(base.reactions ?? {}) };
  for (const [key, count] of Object.entries(persisted.reactions ?? {})) {
    reactions[key] = Math.max(0, (reactions[key] ?? 0) + count);
  }
  return {
    views: Math.max(0, base.views + persisted.views),
    plays: Math.max(0, base.plays + persisted.plays),
    likes: Math.max(0, base.likes + persisted.likes),
    remixes: Math.max(0, base.remixes + persisted.remixes),
    comments: Math.max(0, base.comments + persisted.comments),
    shares: Math.max(0, base.shares + persisted.shares),
    reactions,
  };
}

export class HtmlCommunityCloudError extends Error {
  status: number;
  code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export class HtmlCommunityCloudService {
  private readonly store: HtmlCommunityCloudStore;
  private readonly loadCatalog: () => Promise<HtmlCommunityItem[]>;
  private readonly adminToken?: string;

  constructor(options: {
    store: HtmlCommunityCloudStore;
    loadCatalog?: () => Promise<HtmlCommunityItem[]>;
    adminToken?: string;
  }) {
    this.store = options.store;
    this.loadCatalog = options.loadCatalog ?? loadSeededHtmlCommunityCatalog;
    this.adminToken = options.adminToken?.trim() || undefined;
  }

  private async attachStats(
    seeded: readonly HtmlCommunityItem[],
    submissions: readonly HtmlCommunityItem[],
    store: HtmlCommunityCloudStore = this.store,
  ): Promise<HtmlCommunityItem[]> {
    const ids = [...seeded.map((i) => i.id), ...submissions.map((s) => s.id)];
    const statsMap = await store.getStatsByIds(ids);
    const byId = new Map<string, HtmlCommunityItem>();
    for (const item of seeded) {
      byId.set(item.id, { ...item, stats: mergeStats(item.stats, statsMap.get(item.id)) });
    }
    for (const sub of submissions) {
      byId.set(sub.id, { ...sub, stats: statsMap.get(sub.id) ?? sub.stats });
    }
    return [...byId.values()];
  }

  private async loadPublicCorpus(limit = 500): Promise<HtmlCommunityItem[]> {
    const [seeded, submissions] = await Promise.all([
      this.loadCatalog(),
      this.store.listPublicSubmissions(limit),
    ]);
    return this.attachStats(seeded, submissions);
  }

  private async resolveSingleItem(
    idOrSlug: string,
    store: HtmlCommunityCloudStore = this.store,
  ): Promise<{ item: HtmlCommunityItem; baseStats: HtmlCommunityStats } | null> {
    const sub = await store.getSubmission(idOrSlug);
    if (sub) {
      const persisted = await store.getStats(sub.id);
      return {
        item: { ...sub, stats: persisted ?? sub.stats },
        baseStats: emptyStats(),
      };
    }
    const seeded = await this.loadCatalog();
    const match = seeded.find((entry) => entry.id === idOrSlug || entry.slug === idOrSlug);
    if (!match) return null;
    const persisted = await store.getStats(match.id);
    return {
      item: { ...match, stats: mergeStats(match.stats, persisted) },
      baseStats: match.stats,
    };
  }

  private async resolveProfile(
    viewer: HtmlCloudViewer,
    store: HtmlCommunityCloudStore = this.store,
  ): Promise<HtmlUserProfile> {
    if (!viewer.userId) return defaultProfile(viewer);
    const existing = await store.getProfile(viewer.userId);
    return existing ?? defaultProfile(viewer);
  }

  async listPublicSeoItems(): Promise<HtmlCommunityItem[]> {
    const corpus = await this.loadPublicCorpus(1000);
    return corpus.filter((item) => isVisibleInPublicHtmlCommunity(item));
  }

  async findSeoItem(idOrSlug: string): Promise<HtmlCommunityItem | null> {
    const normalized = idOrSlug.trim();
    if (!normalized) return null;
    const resolved = await this.resolveSingleItem(normalized);
    if (!resolved || !isVisibleInPublicHtmlCommunity(resolved.item)) return null;
    return resolved.item;
  }

  async getFeed(
    viewer: HtmlCloudViewer,
    params: {
      sort?: HtmlCommunitySortMode;
      category?: HtmlCommunityCategory | 'all';
      topic?: string;
      query?: string;
      limit?: number;
      cursor?: string | null;
      excludeIds?: readonly string[];
      seed?: string;
    } = {},
  ): Promise<HtmlCommunityFeedResponse> {
    const [corpus, profile, pendingModerationCount] = await Promise.all([
      this.loadPublicCorpus(500),
      this.resolveProfile(viewer),
      this.store.countPendingModeration(),
    ]);
    const offset = params.cursor ? Math.max(0, Number.parseInt(params.cursor, 10) || 0) : 0;
    const limit = Math.min(60, Math.max(1, params.limit ?? 24));
    const sort: HtmlCommunitySortMode = params.sort ?? 'for_you';
    const ranked = rankHtmlCommunityFeed(corpus, profile, {
      sort,
      category: params.category ?? 'all',
      topic: params.topic,
      query: params.query,
      limit,
      offset,
      seed: params.seed,
      excludeIds: params.excludeIds?.length ? new Set(params.excludeIds) : undefined,
    });

    return {
      items: ranked.items,
      total: ranked.total,
      nextCursor: ranked.nextOffset !== null ? String(ranked.nextOffset) : null,
      sort,
      categoryCounts: ranked.categoryCounts,
      hotItems7d: computeHotHtmlItems(corpus, 7, 5),
      hotItems30d: computeHotHtmlItems(corpus, 30, 5),
      hotTopics: computeHotHtmlTopics(corpus, 12),
      suggestedAuthors: computeSuggestedAuthors(corpus, 6),
      pendingModerationCount,
      viewer: {
        viewerId: profile.viewerId,
        likedIds: profile.likedIds,
        bookmarkedIds: profile.bookmarkedIds,
        reactions: profile.reactions,
        follows: profile.follows,
      },
    };
  }

  async getItem(
    viewer: HtmlCloudViewer,
    idOrSlug: string,
  ): Promise<{
    item: HtmlCommunityItem;
    comments: HtmlCommunityComment[];
    related: HtmlCommunityItem[];
    viewer: { liked: boolean; bookmarked: boolean; reactions: HtmlCommunityReactionId[] };
  }> {
    const [resolved, profile] = await Promise.all([
      this.resolveSingleItem(idOrSlug),
      this.resolveProfile(viewer),
    ]);
    if (!resolved || !canViewItem(resolved.item, viewer)) {
      throw new HtmlCommunityCloudError(404, 'NOT_FOUND', 'HTML creation not found');
    }
    const { item } = resolved;
    const [comments, corpus] = await Promise.all([
      this.store.listComments(item.id),
      this.loadPublicCorpus(200),
    ]);
    const related = corpus
      .filter((entry) => entry.id !== item.id && isVisibleInPublicHtmlCommunity(entry))
      .sort((a, b) => Number(b.category === item.category) - Number(a.category === item.category) || b.stats.likes - a.stats.likes)
      .slice(0, 6);

    return {
      item,
      comments,
      related,
      viewer: {
        liked: profile.likedIds.includes(item.id),
        bookmarked: profile.bookmarkedIds.includes(item.id),
        reactions: profile.reactions[item.id] ?? [],
      },
    };
  }

  async createSubmission(
    viewer: HtmlCloudViewer,
    input: {
      submissionId?: string;
      targetKind?: 'design' | 'game' | 'html' | 'motion';
      targetId?: string;
      filePath?: string;
      slug?: string;
      title?: string;
      description?: string;
      category?: HtmlCommunityCategory;
      tags?: string[];
      shareUrl?: string;
      previewUrl?: string;
      coverUrl?: string | null;
      visibility?: HtmlCommunityVisibility;
      allowRemix?: boolean;
      sourceRepoUrl?: string | null;
      sourceLicense?: string | null;
    },
  ): Promise<{ submission: HtmlCommunityItem }> {
    if (!viewer.signedIn || !viewer.userId) {
      throw new HtmlCommunityCloudError(401, 'UNAUTHORIZED', 'Sign in to publish to HTML Community');
    }
    const deterministicKey = !input.submissionId
      ? (input.targetKind && input.targetId
          ? `${viewer.userId}:${input.targetKind}:${input.targetId}:${input.slug || input.filePath || 'index.html'}`
          : input.shareUrl
            ? `${viewer.userId}:url:${input.shareUrl.trim()}`
            : null)
      : null;
    const derivedId = deterministicKey
      ? `sub-${createHash('sha256').update(deterministicKey).digest('hex').slice(0, 12)}`
      : undefined;
    const lookupId = input.submissionId ?? derivedId;
    const existing = lookupId ? await this.store.getSubmission(lookupId) : null;
    if (input.submissionId && !existing) {
      throw new HtmlCommunityCloudError(404, 'NOT_FOUND', 'Submission not found');
    }
    if (existing && existing.authorId !== viewer.userId) {
      throw new HtmlCommunityCloudError(403, 'FORBIDDEN', 'Only the owner can update this submission');
    }
    const resolvedTitle = (input.title ?? existing?.title ?? '').trim();
    const resolvedShareUrl = (input.shareUrl ?? existing?.shareUrl ?? '').trim();
    if (!resolvedTitle || !resolvedShareUrl) {
      throw new HtmlCommunityCloudError(400, 'INVALID_ARGUMENT', 'title and shareUrl are required');
    }

    const now = Date.now();
    // Use `sub-` prefix so Studio ProfilePage preview/withdraw/resubmit actions recognize cloud submissions.
    const id = existing?.id ?? derivedId ?? `sub-${randomUUID().slice(0, 12)}`;
    const slug = existing?.slug ?? `${safeSlug(input.slug || resolvedTitle)}-${id.slice(-6)}`;
    const visibility: HtmlCommunityVisibility = input.visibility ?? (existing ? 'public' : 'public');
    const tags = normalizeHtmlTags(input.tags ?? existing?.tags ?? []);
    const category = input.category
      ? normalizeHtmlCategory(input.category)
      : existing?.category ?? inferHtmlCategoryFromMetadata({ title: resolvedTitle, description: input.description, tags });

    const savedProfile = await this.store.getProfile(viewer.userId);
    const authorName = savedProfile?.displayName || viewer.displayName;
    const authorHandle = savedProfile?.handle || viewer.handle;
    const authorAvatar = savedProfile?.avatarUrl ?? viewer.avatarUrl ?? null;

    const item: HtmlCommunityItem = {
      id,
      slug,
      title: resolvedTitle,
      description: (input.description ?? existing?.description ?? '').trim(),
      category,
      tags,
      sourceKind: 'user-published',
      deploymentMode: 'cloud',
      shareUrl: resolvedShareUrl,
      previewUrl: input.previewUrl || existing?.previewUrl || resolvedShareUrl,
      coverUrl: input.coverUrl !== undefined ? input.coverUrl : (existing?.coverUrl ?? null),
      sourceRepoUrl: input.sourceRepoUrl !== undefined ? input.sourceRepoUrl : (existing?.sourceRepoUrl ?? null),
      sourceLicense: input.sourceLicense !== undefined ? input.sourceLicense : (existing?.sourceLicense ?? null),
      authorId: viewer.userId,
      authorName,
      authorHandle,
      authorAvatar,
      visibility,
      moderationStatus: visibility === 'public' ? 'pending' : 'none',
      moderationReason: null,
      reviewedAt: null,
      allowRemix: input.allowRemix ?? existing?.allowRemix ?? true,
      remixOfId: existing?.remixOfId ?? null,
      qualityScore: existing?.qualityScore ?? 72,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
      publishedAt: existing?.publishedAt ?? now,
      stats: (await this.store.getStats(id)) ?? emptyStats(),
    };
    await this.store.upsertSubmission(item);
    return { submission: item };
  }

  async withdrawSubmission(viewer: HtmlCloudViewer, id: string): Promise<{ submission: HtmlCommunityItem }> {
    if (!viewer.signedIn || !viewer.userId) {
      throw new HtmlCommunityCloudError(401, 'UNAUTHORIZED', 'Sign in required');
    }
    const existing = await this.store.getSubmission(id);
    if (!existing) throw new HtmlCommunityCloudError(404, 'NOT_FOUND', 'Submission not found');
    if (existing.authorId !== viewer.userId) {
      throw new HtmlCommunityCloudError(403, 'FORBIDDEN', 'Only the owner can withdraw this submission');
    }
    const updated: HtmlCommunityItem = {
      ...existing,
      visibility: 'unlisted',
      moderationStatus: 'none',
      updatedAt: Date.now(),
    };
    await this.store.upsertSubmission(updated);
    return { submission: updated };
  }

  async deleteSubmission(viewer: HtmlCloudViewer, id: string): Promise<{ deleted: boolean }> {
    if (!viewer.signedIn || !viewer.userId) {
      throw new HtmlCommunityCloudError(401, 'UNAUTHORIZED', 'Sign in required');
    }
    const existing = await this.store.getSubmission(id);
    if (!existing) throw new HtmlCommunityCloudError(404, 'NOT_FOUND', 'Submission not found');
    if (existing.authorId !== viewer.userId) {
      throw new HtmlCommunityCloudError(403, 'FORBIDDEN', 'Only the owner can delete this submission');
    }
    const deleted = await this.store.deleteSubmission(existing.id);
    return { deleted };
  }

  async interact(
    viewer: HtmlCloudViewer,
    itemId: string,
    input: {
      action: HtmlUserEngagementAction;
      on?: boolean;
      reaction?: HtmlCommunityReactionId;
      dwellMs?: number;
    },
  ): Promise<{ item: HtmlCommunityItem; viewer: HtmlUserProfile }> {
    if (STATEFUL_TOGGLE_ACTIONS.has(input.action) && (!viewer.signedIn || !viewer.userId)) {
      throw new HtmlCommunityCloudError(401, 'UNAUTHORIZED', 'Sign in to like, react, or bookmark creations');
    }

    const execute = async (scopedStore: HtmlCommunityCloudStore) => {
      const resolved = await this.resolveSingleItem(itemId, scopedStore);
      if (!resolved || !canViewItem(resolved.item, viewer)) {
        throw new HtmlCommunityCloudError(404, 'NOT_FOUND', 'HTML creation not found');
      }
      const { item: target, baseStats } = resolved;
      const profile = await this.resolveProfile(viewer, scopedStore);
      const toggleOn = input.on ?? true;
      const delta: HtmlStatsDelta = {};

      if (input.action === 'view') delta.views = 1;
      else if (input.action === 'dwell') delta.plays = 1;
      else if (input.action === 'share') delta.shares = 1;
      else if (input.action === 'remix') delta.remixes = 1;
      else if (input.action === 'like') {
        const hasLiked = profile.likedIds.includes(target.id);
        if (toggleOn && !hasLiked) {
          profile.likedIds = [...profile.likedIds, target.id];
          delta.likes = 1;
        } else if (!toggleOn && hasLiked) {
          profile.likedIds = profile.likedIds.filter((id) => id !== target.id);
          delta.likes = -1;
        }
      } else if (input.action === 'bookmark') {
        const hasBookmarked = profile.bookmarkedIds.includes(target.id);
        if (toggleOn && !hasBookmarked) {
          profile.bookmarkedIds = [...profile.bookmarkedIds, target.id];
        } else if (!toggleOn && hasBookmarked) {
          profile.bookmarkedIds = profile.bookmarkedIds.filter((id) => id !== target.id);
        }
      } else if (input.action === 'not_interested') {
        if (!profile.notInterestedIds.includes(target.id)) {
          profile.notInterestedIds = [...profile.notInterestedIds, target.id];
        }
      } else if (input.action === 'reaction' && input.reaction) {
        if ((HTML_COMMUNITY_REACTIONS as readonly string[]).includes(input.reaction)) {
          const list = new Set(profile.reactions[target.id] ?? []);
          if (toggleOn && !list.has(input.reaction)) {
            list.add(input.reaction);
            delta.reactionDelta = { id: input.reaction, delta: 1 };
          } else if (!toggleOn && list.has(input.reaction)) {
            list.delete(input.reaction);
            delta.reactionDelta = { id: input.reaction, delta: -1 };
          }
          profile.reactions[target.id] = [...list];
        }
      }

      const persistedStats = await scopedStore.incrementStats(target.id, delta);

      if (viewer.signedIn && viewer.userId) {
        const event: HtmlUserEngagementEvent = {
          itemId: target.id,
          category: target.category,
          tags: target.tags,
          authorId: target.authorId,
          action: input.action,
          ...(typeof input.dwellMs === 'number' ? { dwellMs: Math.max(0, Math.min(3_600_000, input.dwellMs)) } : {}),
          at: Date.now(),
        };
        profile.engagements = [...profile.engagements.slice(-199), event];
        profile.updatedAt = Date.now();
        await scopedStore.saveProfile(profile);
      }

      return {
        item: { ...target, stats: mergeStats(baseStats, persistedStats) },
        viewer: profile,
      };
    };

    return viewer.signedIn && viewer.userId
      ? this.store.withUserLock(viewer.userId, execute)
      : execute(this.store);
  }

  async addComment(
    viewer: HtmlCloudViewer,
    itemId: string,
    input: { body: string; parentId?: string | null; anchor?: HtmlCommentAnchor | null },
  ): Promise<{ comment: HtmlCommunityComment; comments: HtmlCommunityComment[] }> {
    if (!viewer.signedIn || !viewer.userId) {
      throw new HtmlCommunityCloudError(401, 'UNAUTHORIZED', 'Sign in to post comments');
    }
    const resolved = await this.resolveSingleItem(itemId);
    if (!resolved || !canViewItem(resolved.item, viewer)) {
      throw new HtmlCommunityCloudError(404, 'NOT_FOUND', 'HTML creation not found');
    }
    const target = resolved.item;

    const body = input.body.trim();
    if (!body || body.length > 2000) {
      throw new HtmlCommunityCloudError(400, 'INVALID_ARGUMENT', 'Comment body must be 1..2000 characters');
    }

    let anchor: HtmlCommentAnchor | null = null;
    if (input.anchor) {
      const { x, y, label } = input.anchor;
      if (Number.isFinite(x) && Number.isFinite(y) && x >= 0 && x <= 100 && y >= 0 && y <= 100) {
        anchor = {
          x: Math.round(x * 100) / 100,
          y: Math.round(y * 100) / 100,
          ...(label?.trim() ? { label: label.trim().slice(0, 64) } : {}),
        };
      }
    }

    const comment: HtmlCommunityComment = {
      id: `cmt-${randomUUID().slice(0, 12)}`,
      itemId: target.id,
      parentId: input.parentId?.trim() || null,
      authorId: viewer.userId,
      authorName: viewer.displayName,
      body,
      anchor,
      createdAt: Date.now(),
    };
    await this.store.insertComment(comment);
    await this.store.incrementStats(target.id, { comments: 1 });

    const comments = await this.store.listComments(target.id);
    return { comment, comments };
  }

  async getProfile(viewer: HtmlCloudViewer): Promise<HtmlUserProfileResponse> {
    const [profile, authorSubs, seeded] = await Promise.all([
      this.resolveProfile(viewer),
      viewer.userId ? this.store.listAuthorSubmissions(viewer.userId, 200) : Promise.resolve([]),
      this.loadCatalog(),
    ]);

    const referencedIds = new Set([...profile.bookmarkedIds, ...profile.likedIds]);
    const seededMap = new Map(seeded.map((item) => [item.id, item]));
    const authorSubMap = new Map(authorSubs.map((sub) => [sub.id, sub]));

    const extraSubmissions: HtmlCommunityItem[] = [];
    for (const id of referencedIds) {
      if (seededMap.has(id) || authorSubMap.has(id)) continue;
      const found = await this.store.getSubmission(id);
      if (found) extraSubmissions.push(found);
    }

    const allRelevantIds = [
      ...authorSubs.map((s) => s.id),
      ...extraSubmissions.map((s) => s.id),
      ...[...referencedIds].filter((id) => seededMap.has(id)),
    ];
    const statsMap = await this.store.getStatsByIds(allRelevantIds);

    const publications = authorSubs.map((sub) => ({
      ...sub,
      stats: statsMap.get(sub.id) ?? sub.stats,
    }));

    const itemLookup = new Map<string, HtmlCommunityItem>();
    for (const item of publications) itemLookup.set(item.id, item);
    for (const sub of extraSubmissions) {
      itemLookup.set(sub.id, { ...sub, stats: statsMap.get(sub.id) ?? sub.stats });
    }
    for (const id of referencedIds) {
      const seed = seededMap.get(id);
      if (seed && !itemLookup.has(id)) {
        itemLookup.set(id, { ...seed, stats: mergeStats(seed.stats, statsMap.get(id)) });
      }
    }

    const savedItems = profile.bookmarkedIds
      .map((id) => itemLookup.get(id))
      .filter((item): item is HtmlCommunityItem => Boolean(item && canViewItem(item, viewer)));
    const likedItems = profile.likedIds
      .map((id) => itemLookup.get(id))
      .filter((item): item is HtmlCommunityItem => Boolean(item && canViewItem(item, viewer)));

    return {
      profile,
      account: {
        signedIn: viewer.signedIn,
        name: viewer.displayName,
        email: viewer.email ?? null,
        plan: viewer.plan ?? null,
        avatarUrl: viewer.avatarUrl ?? null,
      },
      metrics: {
        publishedCount: publications.length,
        cloudLiveCount: publications.filter((p) => p.deploymentMode === 'cloud').length,
        approvedCommunityCount: publications.filter((p) => isVisibleInPublicHtmlCommunity(p)).length,
        pendingReviewCount: publications.filter((p) => p.moderationStatus === 'pending').length,
        totalViews: publications.reduce((sum, p) => sum + p.stats.views, 0),
        totalLikes: publications.reduce((sum, p) => sum + p.stats.likes, 0),
        totalRemixes: publications.reduce((sum, p) => sum + p.stats.remixes, 0),
        totalComments: publications.reduce((sum, p) => sum + p.stats.comments, 0),
      },
      publications,
      savedItems,
      likedItems,
    };
  }

  async updateProfile(
    viewer: HtmlCloudViewer,
    patch: {
      displayName?: string;
      handle?: string;
      bio?: string;
      website?: string | null;
      avatarUrl?: string | null;
      coverUrl?: string | null;
      coverPreset?: HtmlProfileCoverPreset;
    },
  ): Promise<{ profile: HtmlUserProfile }> {
    if (!viewer.signedIn || !viewer.userId) {
      throw new HtmlCommunityCloudError(401, 'UNAUTHORIZED', 'Sign in to update profile');
    }
    return this.store.withUserLock(viewer.userId, async (scopedStore) => {
      const profile = await this.resolveProfile(viewer, scopedStore);
      const updated: HtmlUserProfile = {
        ...profile,
        displayName: patch.displayName?.trim().slice(0, 64) || profile.displayName,
        handle: patch.handle?.trim().replace(/[^a-zA-Z0-9._-]/g, '').slice(0, 32) || profile.handle,
        bio: patch.bio !== undefined ? patch.bio.trim().slice(0, 280) : profile.bio,
        website: patch.website !== undefined ? (patch.website?.trim().slice(0, 256) || null) : profile.website,
        avatarUrl: patch.avatarUrl !== undefined ? (patch.avatarUrl?.trim().slice(0, 512) || null) : profile.avatarUrl,
        coverUrl: patch.coverUrl !== undefined ? (patch.coverUrl?.trim().slice(0, 512) || null) : profile.coverUrl,
        coverPreset:
          patch.coverPreset && (HTML_PROFILE_COVER_PRESETS as readonly string[]).includes(patch.coverPreset)
            ? patch.coverPreset
            : profile.coverPreset,
        updatedAt: Date.now(),
      };
      await scopedStore.saveProfile(updated);
      return { profile: updated };
    });
  }

  async uploadProfileMedia(
    viewer: HtmlCloudViewer,
    input: { kind: 'avatar' | 'cover'; dataBase64: string; mime: string },
  ): Promise<{ url: string; profile: HtmlUserProfile }> {
    if (!viewer.signedIn || !viewer.userId) {
      throw new HtmlCommunityCloudError(401, 'UNAUTHORIZED', 'Sign in to upload profile media');
    }
    const mime = input.mime.trim().toLowerCase();
    if (!ALLOWED_PROFILE_MEDIA_MIMES.has(mime)) {
      throw new HtmlCommunityCloudError(400, 'INVALID_MEDIA_TYPE', 'Only PNG, JPEG, WebP, and GIF images are supported');
    }
    const cleaned = input.dataBase64.replace(/^data:[^;]+;base64,/i, '').replace(/\s+/g, '');
    if (!cleaned || !/^[A-Za-z0-9+/]+={0,2}$/.test(cleaned)) {
      throw new HtmlCommunityCloudError(400, 'INVALID_ARGUMENT', 'Invalid base64 image payload');
    }
    const decoded = Buffer.from(cleaned, 'base64');
    if (decoded.byteLength === 0 || decoded.byteLength > MAX_PROFILE_MEDIA_BYTES) {
      throw new HtmlCommunityCloudError(413, 'PAYLOAD_TOO_LARGE', 'Profile image must be under 4 MB');
    }
    const dataUrl = `data:${mime};base64,${decoded.toString('base64')}`;
    return this.store.withUserLock(viewer.userId, async (scopedStore) => {
      const profile = await this.resolveProfile(viewer, scopedStore);
      const updated: HtmlUserProfile = {
        ...profile,
        ...(input.kind === 'avatar' ? { avatarUrl: dataUrl } : { coverUrl: dataUrl }),
        updatedAt: Date.now(),
      };
      await scopedStore.saveProfile(updated);
      return { url: dataUrl, profile: updated };
    });
  }

  async updateFollows(
    viewer: HtmlCloudViewer,
    patch: {
      category?: HtmlCommunityCategory;
      topic?: string;
      authorId?: string;
      on?: boolean;
      resetRecommendations?: boolean;
    },
  ): Promise<{ follows: HtmlUserFollows }> {
    if (!viewer.signedIn || !viewer.userId) {
      throw new HtmlCommunityCloudError(401, 'UNAUTHORIZED', 'Sign in to update follows');
    }
    return this.store.withUserLock(viewer.userId, async (scopedStore) => {
      const profile = await this.resolveProfile(viewer, scopedStore);
      const on = patch.on ?? true;
      const toggle = <T extends string>(arr: T[], value: T): T[] =>
        on ? (arr.includes(value) ? arr : [...arr, value]) : arr.filter((v) => v !== value);

      if (patch.category) {
        profile.follows.categories = toggle(profile.follows.categories, normalizeHtmlCategory(patch.category));
      }
      if (patch.topic?.trim()) {
        profile.follows.topics = toggle(profile.follows.topics, patch.topic.trim().toLowerCase());
      }
      if (patch.authorId?.trim()) {
        profile.follows.authors = toggle(profile.follows.authors, patch.authorId.trim());
      }
      if (patch.resetRecommendations) {
        profile.notInterestedIds = [];
        profile.engagements = [];
      }
      profile.updatedAt = Date.now();
      await scopedStore.saveProfile(profile);
      return { follows: profile.follows };
    });
  }

  async moderateSubmission(
    actorId: string,
    itemId: string,
    decision: 'approved' | 'featured' | 'rejected' | 'pending',
    reason: string | null,
    providedToken: string | undefined,
  ): Promise<{ submission: HtmlCommunityItem }> {
    if (!this.adminToken) {
      throw new HtmlCommunityCloudError(403, 'MODERATION_NOT_CONFIGURED', 'Moderation token is not configured');
    }
    const actual = Buffer.from(providedToken?.trim() ?? '');
    const expected = Buffer.from(this.adminToken);
    if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) {
      throw new HtmlCommunityCloudError(403, 'FORBIDDEN', 'Invalid moderation token');
    }
    const existing = await this.store.getSubmission(itemId);
    if (!existing) throw new HtmlCommunityCloudError(404, 'NOT_FOUND', 'Submission not found');

    const now = Date.now();
    const updated: HtmlCommunityItem = {
      ...existing,
      moderationStatus: decision,
      moderationReason: reason?.trim().slice(0, 500) || null,
      reviewedAt: now,
      updatedAt: now,
    };
    await this.store.upsertSubmission(updated);
    await this.store.appendModerationLog({
      itemId: existing.id,
      decision,
      reason: updated.moderationReason ?? null,
      actorId,
    });
    return { submission: updated };
  }
}
