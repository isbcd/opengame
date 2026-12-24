import { and, asc, desc, eq, inArray, sql } from 'drizzle-orm';
import {
  HTML_PROFILE_COVER_PRESETS,
  normalizeHtmlCategory,
  type HtmlCommunityComment,
  type HtmlCommunityItem,
  type HtmlCommunityModerationStatus,
  type HtmlCommunityStats,
  type HtmlCommunityVisibility,
  type HtmlProfileCoverPreset,
  type HtmlUserProfile,
} from '../../shared/html-community.ts';
import type { Database } from '../db/client.ts';
import { asInsert, asUpdate } from '../db/helpers.ts';
import {
  htmlCommunityComments,
  htmlCommunityModerationLog,
  htmlCommunityProfiles,
  htmlCommunityStats,
  htmlCommunitySubmissions,
} from '../db/schema/html-community.ts';

export type HtmlStatsDelta = {
  views?: number;
  plays?: number;
  likes?: number;
  remixes?: number;
  comments?: number;
  shares?: number;
  reactionDelta?: { id: string; delta: number };
};

export interface HtmlCommunityCloudStore {
  listPublicSubmissions(limit?: number): Promise<HtmlCommunityItem[]>;
  listAuthorSubmissions(authorId: string, limit?: number): Promise<HtmlCommunityItem[]>;
  countPendingModeration(): Promise<number>;
  getSubmission(idOrSlug: string): Promise<HtmlCommunityItem | null>;
  upsertSubmission(item: HtmlCommunityItem): Promise<HtmlCommunityItem>;
  deleteSubmission(id: string): Promise<boolean>;
  getStatsByIds(itemIds: readonly string[]): Promise<Map<string, HtmlCommunityStats>>;
  getStats(itemId: string): Promise<HtmlCommunityStats | null>;
  incrementStats(itemId: string, delta: HtmlStatsDelta): Promise<HtmlCommunityStats>;
  listComments(itemId: string): Promise<HtmlCommunityComment[]>;
  insertComment(comment: HtmlCommunityComment): Promise<HtmlCommunityComment>;
  getProfile(userId: string): Promise<HtmlUserProfile | null>;
  saveProfile(profile: HtmlUserProfile): Promise<HtmlUserProfile>;
  withUserLock<T>(userId: string, fn: (scopedStore: HtmlCommunityCloudStore) => Promise<T>): Promise<T>;
  appendModerationLog(entry: {
    itemId: string;
    decision: 'approved' | 'featured' | 'rejected' | 'pending';
    reason: string | null;
    actorId: string;
  }): Promise<void>;
}

function emptyStats(): HtmlCommunityStats {
  return { views: 0, plays: 0, likes: 0, remixes: 0, comments: 0, shares: 0, reactions: {} };
}

function rowToItem(row: typeof htmlCommunitySubmissions.$inferSelect): HtmlCommunityItem {
  return {
    id: row.id,
    slug: row.slug,
    title: row.title,
    description: row.description,
    category: normalizeHtmlCategory(row.category),
    tags: Array.isArray(row.tags) ? row.tags : [],
    sourceKind: (row.sourceKind as HtmlCommunityItem['sourceKind']) || 'user-published',
    deploymentMode: (row.deploymentMode as HtmlCommunityItem['deploymentMode']) || 'cloud',
    shareUrl: row.shareUrl,
    previewUrl: row.previewUrl,
    coverUrl: row.coverUrl,
    sourceRepoUrl: row.sourceRepoUrl,
    sourceLicense: row.sourceLicense,
    authorId: row.authorId,
    authorName: row.authorName,
    authorHandle: row.authorHandle,
    authorAvatar: row.authorAvatar,
    visibility: (row.visibility as HtmlCommunityVisibility) || 'public',
    moderationStatus: (row.moderationStatus as HtmlCommunityModerationStatus) || 'pending',
    moderationReason: row.moderationReason,
    reviewedAt: row.reviewedAt ? row.reviewedAt.getTime() : null,
    preflight: row.preflightJson ?? undefined,
    allowRemix: row.allowRemix,
    remixOfId: row.remixOfId,
    qualityScore: row.qualityScore,
    createdAt: row.createdAt.getTime(),
    updatedAt: row.updatedAt.getTime(),
    publishedAt: row.publishedAt.getTime(),
    stats: emptyStats(),
    webPublish: row.webPublishJson ?? undefined,
  };
}

function rowToProfile(row: typeof htmlCommunityProfiles.$inferSelect): HtmlUserProfile {
  const preset = (HTML_PROFILE_COVER_PRESETS as readonly string[]).includes(row.coverPreset)
    ? (row.coverPreset as HtmlProfileCoverPreset)
    : 'aurora';
  const rawFollows = row.followsJson ?? { categories: [], topics: [], authors: [] };
  return {
    viewerId: row.userId,
    displayName: row.displayName,
    handle: row.handle,
    bio: row.bio,
    website: row.website,
    avatarUrl: row.avatarUrl,
    coverUrl: row.coverUrl,
    coverPreset: preset,
    follows: {
      categories: Array.isArray(rawFollows.categories) ? rawFollows.categories : [],
      topics: Array.isArray(rawFollows.topics) ? rawFollows.topics : [],
      authors: Array.isArray(rawFollows.authors) ? rawFollows.authors : [],
    },
    likedIds: Array.isArray(row.likedIds) ? row.likedIds : [],
    bookmarkedIds: Array.isArray(row.bookmarkedIds) ? row.bookmarkedIds : [],
    notInterestedIds: Array.isArray(row.notInterestedIds) ? row.notInterestedIds : [],
    reactions: row.reactionsJson && typeof row.reactionsJson === 'object' ? row.reactionsJson : {},
    engagements: Array.isArray(row.engagementsJson) ? row.engagementsJson : [],
    updatedAt: row.updatedAt.getTime(),
  };
}

function rowToStats(row: typeof htmlCommunityStats.$inferSelect): HtmlCommunityStats {
  return {
    views: row.views,
    plays: row.plays,
    likes: row.likes,
    remixes: row.remixes,
    comments: row.comments,
    shares: row.shares,
    reactions: row.reactionsJson && typeof row.reactionsJson === 'object' ? row.reactionsJson : {},
  };
}

type DbExecutor = Pick<Database, 'select' | 'insert' | 'delete' | 'execute'> & {
  transaction?: Database['transaction'];
};

function createStoreOnExecutor(exec: DbExecutor, inTransaction: boolean): HtmlCommunityCloudStore {
  const store: HtmlCommunityCloudStore = {
    async listPublicSubmissions(limit = 500) {
      const safeLimit = Math.min(2000, Math.max(1, limit));
      const rows = await exec
        .select()
        .from(htmlCommunitySubmissions)
        .where(and(
          eq(htmlCommunitySubmissions.visibility, 'public'),
          inArray(htmlCommunitySubmissions.moderationStatus, ['approved', 'featured']),
        ))
        .orderBy(desc(htmlCommunitySubmissions.publishedAt))
        .limit(safeLimit);
      return rows.map(rowToItem);
    },
    async listAuthorSubmissions(authorId, limit = 200) {
      const safeLimit = Math.min(1000, Math.max(1, limit));
      const rows = await exec
        .select()
        .from(htmlCommunitySubmissions)
        .where(eq(htmlCommunitySubmissions.authorId, authorId))
        .orderBy(desc(htmlCommunitySubmissions.updatedAt))
        .limit(safeLimit);
      return rows.map(rowToItem);
    },
    async countPendingModeration() {
      const [row] = await exec
        .select({ count: sql<number>`count(*)::int` })
        .from(htmlCommunitySubmissions)
        .where(and(
          eq(htmlCommunitySubmissions.visibility, 'public'),
          eq(htmlCommunitySubmissions.moderationStatus, 'pending'),
        ));
      return Number(row?.count ?? 0);
    },
    async getSubmission(idOrSlug) {
      const [byId] = await exec
        .select()
        .from(htmlCommunitySubmissions)
        .where(eq(htmlCommunitySubmissions.id, idOrSlug))
        .limit(1);
      if (byId) return rowToItem(byId);
      const [bySlug] = await exec
        .select()
        .from(htmlCommunitySubmissions)
        .where(eq(htmlCommunitySubmissions.slug, idOrSlug))
        .limit(1);
      return bySlug ? rowToItem(bySlug) : null;
    },
    async upsertSubmission(item) {
      const payload = {
        id: item.id,
        slug: item.slug,
        authorId: item.authorId,
        authorName: item.authorName,
        authorHandle: item.authorHandle ?? null,
        authorAvatar: item.authorAvatar ?? null,
        title: item.title,
        description: item.description,
        category: item.category,
        tags: item.tags,
        sourceKind: item.sourceKind,
        deploymentMode: item.deploymentMode,
        shareUrl: item.shareUrl,
        previewUrl: item.previewUrl,
        coverUrl: item.coverUrl ?? null,
        sourceRepoUrl: item.sourceRepoUrl ?? null,
        sourceLicense: item.sourceLicense ?? null,
        visibility: item.visibility,
        moderationStatus: item.moderationStatus,
        moderationReason: item.moderationReason ?? null,
        reviewedAt: item.reviewedAt ? new Date(item.reviewedAt) : null,
        allowRemix: item.allowRemix,
        remixOfId: item.remixOfId ?? null,
        qualityScore: item.qualityScore,
        entryPath: null,
        webPublishJson: item.webPublish ?? null,
        preflightJson: item.preflight ?? null,
        createdAt: new Date(item.createdAt),
        updatedAt: new Date(item.updatedAt),
        publishedAt: new Date(item.publishedAt),
      };
      await exec
        .insert(htmlCommunitySubmissions)
        .values(asInsert(htmlCommunitySubmissions, payload))
        .onConflictDoUpdate({
          target: htmlCommunitySubmissions.id,
          set: asUpdate(htmlCommunitySubmissions, {
            title: payload.title,
            description: payload.description,
            category: payload.category,
            tags: payload.tags,
            shareUrl: payload.shareUrl,
            previewUrl: payload.previewUrl,
            coverUrl: payload.coverUrl,
            sourceRepoUrl: payload.sourceRepoUrl,
            sourceLicense: payload.sourceLicense,
            visibility: payload.visibility,
            moderationStatus: payload.moderationStatus,
            moderationReason: payload.moderationReason,
            reviewedAt: payload.reviewedAt,
            allowRemix: payload.allowRemix,
            qualityScore: payload.qualityScore,
            webPublishJson: payload.webPublishJson,
            preflightJson: payload.preflightJson,
            updatedAt: payload.updatedAt,
            publishedAt: payload.publishedAt,
          }),
        });
      return item;
    },
    async deleteSubmission(id) {
      const deleted = await exec
        .delete(htmlCommunitySubmissions)
        .where(eq(htmlCommunitySubmissions.id, id))
        .returning({ id: htmlCommunitySubmissions.id });
      return deleted.length > 0;
    },
    async getStatsByIds(itemIds) {
      const uniqueIds = [...new Set(itemIds.filter(Boolean))];
      const map = new Map<string, HtmlCommunityStats>();
      if (uniqueIds.length === 0) return map;
      const rows = await exec
        .select()
        .from(htmlCommunityStats)
        .where(inArray(htmlCommunityStats.itemId, uniqueIds));
      for (const row of rows) {
        map.set(row.itemId, rowToStats(row));
      }
      return map;
    },
    async getStats(itemId) {
      const [row] = await exec
        .select()
        .from(htmlCommunityStats)
        .where(eq(htmlCommunityStats.itemId, itemId))
        .limit(1);
      return row ? rowToStats(row) : null;
    },
    async incrementStats(itemId, delta) {
      const dv = Math.trunc(delta.views ?? 0);
      const dp = Math.trunc(delta.plays ?? 0);
      const dl = Math.trunc(delta.likes ?? 0);
      const dr = Math.trunc(delta.remixes ?? 0);
      const dc = Math.trunc(delta.comments ?? 0);
      const ds = Math.trunc(delta.shares ?? 0);
      const initialReactions: Record<string, number> =
        delta.reactionDelta && delta.reactionDelta.delta > 0
          ? { [delta.reactionDelta.id]: Math.trunc(delta.reactionDelta.delta) }
          : {};
      const reactionKey = delta.reactionDelta?.id;
      const reactionStep = delta.reactionDelta ? Math.trunc(delta.reactionDelta.delta) : 0;

      const nextReactionsSql = reactionKey && reactionStep !== 0
        ? sql`jsonb_set(
            ${htmlCommunityStats.reactionsJson},
            ARRAY[${reactionKey}],
            to_jsonb(GREATEST(0, COALESCE((${htmlCommunityStats.reactionsJson} ->> ${reactionKey})::int, 0) + ${reactionStep})),
            true
          )`
        : htmlCommunityStats.reactionsJson;

      const [updated] = await exec
        .insert(htmlCommunityStats)
        .values(asInsert(htmlCommunityStats, {
          itemId,
          views: Math.max(0, dv),
          plays: Math.max(0, dp),
          likes: Math.max(0, dl),
          remixes: Math.max(0, dr),
          comments: Math.max(0, dc),
          shares: Math.max(0, ds),
          reactionsJson: initialReactions,
          updatedAt: new Date(),
        }))
        .onConflictDoUpdate({
          target: htmlCommunityStats.itemId,
          set: asUpdate(htmlCommunityStats, {
            views: sql`GREATEST(0, ${htmlCommunityStats.views} + ${dv})`,
            plays: sql`GREATEST(0, ${htmlCommunityStats.plays} + ${dp})`,
            likes: sql`GREATEST(0, ${htmlCommunityStats.likes} + ${dl})`,
            remixes: sql`GREATEST(0, ${htmlCommunityStats.remixes} + ${dr})`,
            comments: sql`GREATEST(0, ${htmlCommunityStats.comments} + ${dc})`,
            shares: sql`GREATEST(0, ${htmlCommunityStats.shares} + ${ds})`,
            reactionsJson: nextReactionsSql,
            updatedAt: sql`now()`,
          }),
        })
        .returning();
      return updated ? rowToStats(updated) : emptyStats();
    },
    async listComments(itemId) {
      const rows = await exec
        .select()
        .from(htmlCommunityComments)
        .where(eq(htmlCommunityComments.itemId, itemId))
        .orderBy(asc(htmlCommunityComments.createdAt))
        .limit(500);
      return rows.map((row) => ({
        id: row.id,
        itemId: row.itemId,
        parentId: row.parentId,
        authorId: row.authorId,
        authorName: row.authorName,
        body: row.body,
        anchor:
          typeof row.anchorX === 'number' && typeof row.anchorY === 'number'
            ? { x: row.anchorX, y: row.anchorY, ...(row.anchorLabel ? { label: row.anchorLabel } : {}) }
            : null,
        createdAt: row.createdAt.getTime(),
      }));
    },
    async insertComment(comment) {
      await exec.insert(htmlCommunityComments).values(asInsert(htmlCommunityComments, {
        id: comment.id,
        itemId: comment.itemId,
        parentId: comment.parentId ?? null,
        authorId: comment.authorId,
        authorName: comment.authorName,
        body: comment.body,
        anchorX: comment.anchor?.x ?? null,
        anchorY: comment.anchor?.y ?? null,
        anchorLabel: comment.anchor?.label ?? null,
        createdAt: new Date(comment.createdAt),
      }));
      return comment;
    },
    async getProfile(userId) {
      const [row] = await exec
        .select()
        .from(htmlCommunityProfiles)
        .where(eq(htmlCommunityProfiles.userId, userId))
        .limit(1);
      return row ? rowToProfile(row) : null;
    },
    async saveProfile(profile) {
      const payload = {
        userId: profile.viewerId,
        displayName: profile.displayName,
        handle: profile.handle,
        bio: profile.bio,
        website: profile.website ?? null,
        avatarUrl: profile.avatarUrl ?? null,
        coverUrl: profile.coverUrl ?? null,
        coverPreset: profile.coverPreset ?? 'aurora',
        likedIds: profile.likedIds,
        bookmarkedIds: profile.bookmarkedIds,
        notInterestedIds: profile.notInterestedIds,
        reactionsJson: profile.reactions,
        followsJson: profile.follows,
        engagementsJson: profile.engagements.slice(-200),
        updatedAt: new Date(profile.updatedAt),
      };
      await exec
        .insert(htmlCommunityProfiles)
        .values(asInsert(htmlCommunityProfiles, payload))
        .onConflictDoUpdate({
          target: htmlCommunityProfiles.userId,
          set: asUpdate(htmlCommunityProfiles, {
            displayName: payload.displayName,
            handle: payload.handle,
            bio: payload.bio,
            website: payload.website,
            avatarUrl: payload.avatarUrl,
            coverUrl: payload.coverUrl,
            coverPreset: payload.coverPreset,
            likedIds: payload.likedIds,
            bookmarkedIds: payload.bookmarkedIds,
            notInterestedIds: payload.notInterestedIds,
            reactionsJson: payload.reactionsJson,
            followsJson: payload.followsJson,
            engagementsJson: payload.engagementsJson,
            updatedAt: payload.updatedAt,
          }),
        });
      return profile;
    },
    async withUserLock<T>(userId: string, fn: (scopedStore: HtmlCommunityCloudStore) => Promise<T>): Promise<T> {
      if (inTransaction || !exec.transaction) {
        return fn(store);
      }
      return exec.transaction(async (tx) => {
        await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`html_community_user:${userId}`}))`);
        return fn(createStoreOnExecutor(tx as unknown as DbExecutor, true));
      });
    },
    async appendModerationLog(entry) {
      await exec.insert(htmlCommunityModerationLog).values(asInsert(htmlCommunityModerationLog, {
        itemId: entry.itemId,
        decision: entry.decision,
        reason: entry.reason,
        actorId: entry.actorId,
      }));
    },
  };
  return store;
}

export function createPgHtmlCommunityStore(db: Database): HtmlCommunityCloudStore {
  return createStoreOnExecutor(db, false);
}
