import type { Entitlement, PrismaClient } from '@prisma/client';

import { createTopicService, type ChapterView, type LessonView, type TopicTreeView } from '../topics/index.js';
import type { EventSink } from '../webhooks/events.js';

/**
 * Freemium gating for the course hierarchy.
 *
 * Free lessons launch for anyone; paid lessons need an active entitlement for
 * their topic. The engine never takes payments: the host's commerce layer
 * grants and revokes entitlements through this service.
 */

export class EntitlementError extends Error {
  constructor(
    public readonly status: 400 | 404,
    public readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'EntitlementError';
  }
}

export interface EntitlementDeps {
  prisma: PrismaClient;
  events?: EventSink | undefined;
}

export type EntitlementStatusView = 'active' | 'expired' | 'revoked';

export interface EntitlementView {
  id: string;
  learnerId: string;
  topicId: string;
  status: EntitlementStatusView;
  source: string;
  grantedAt: string;
  expiresAt: string | null;
  revokedAt: string | null;
}

export interface LessonAccess {
  allowed: boolean;
  reason: 'free' | 'entitled' | 'no_entitlement';
  lessonId: string;
  topicId: string;
  courseId: string;
  accessTier: 'free' | 'paid';
  /** The grant that unlocked a paid lesson, if any. */
  entitlementId: string | null;
}

export interface OutlineView extends Omit<TopicTreeView, 'chapters'> {
  /** Whether the learner holds an active entitlement for the topic. */
  entitled: boolean;
  chapters: Array<Omit<ChapterView, 'lessons'> & { lessons: OutlineLessonView[] }>;
}

export interface OutlineLessonView extends LessonView {
  locked: boolean;
}

type Body = Record<string, unknown> | null | undefined;

const STATUSES: readonly EntitlementStatusView[] = ['active', 'expired', 'revoked'];
const MAX_LEARNER_ID = 255;
const MAX_SOURCE = 100;

export function createEntitlementService(deps: EntitlementDeps) {
  const { prisma } = deps;
  const topics = createTopicService({ prisma });

  /** The learner's newest grant for the topic that is active right now, if any. */
  async function activeGrant(tenantId: string, learnerId: string, topicId: string): Promise<Entitlement | null> {
    const grants = await prisma.entitlement.findMany({
      where: { tenantId, learnerId, topicId, status: 'ACTIVE' },
      orderBy: { grantedAt: 'desc' },
    });
    const now = new Date();
    return grants.find((g) => statusOf(g, now) === 'active') ?? null;
  }

  /** Whether `learnerId` may launch the lesson right now. */
  async function access(tenantId: string, learnerId: string, lessonId: string): Promise<LessonAccess> {
    const lesson = await prisma.lesson.findFirst({
      where: { id: lessonId, tenantId },
      include: { chapter: { select: { topicId: true } } },
    });
    if (!lesson) throw new EntitlementError(404, 'lesson_not_found', 'Lesson not found');
    const base = {
      lessonId: lesson.id,
      topicId: lesson.chapter.topicId,
      courseId: lesson.courseId,
      accessTier: lesson.accessTier === 'FREE' ? ('free' as const) : ('paid' as const),
    };
    if (lesson.accessTier === 'FREE') return { ...base, allowed: true, reason: 'free', entitlementId: null };
    const grant = await activeGrant(tenantId, learnerId, lesson.chapter.topicId);
    return grant
      ? { ...base, allowed: true, reason: 'entitled', entitlementId: grant.id }
      : { ...base, allowed: false, reason: 'no_entitlement', entitlementId: null };
  }

  return {
    async grant(tenantId: string, body: Body): Promise<EntitlementView> {
      const learnerId = readLearnerId(body?.learnerId);
      const topicId = readRequired(body?.topicId, 'topicId');
      const source = readSource(body?.source);
      const expiresAt = readExpiresAt(body?.expiresAt);
      const topic = await prisma.topic.findFirst({ where: { id: topicId, tenantId }, select: { id: true } });
      if (!topic) throw new EntitlementError(404, 'topic_not_found', 'Topic not found');

      const view = toView(
        await prisma.entitlement.create({ data: { tenantId, learnerId, topicId: topic.id, source, expiresAt } }),
      );
      deps.events?.emit(tenantId, 'entitlement.granted', { ...view });
      return view;
    },

    async listForLearner(
      tenantId: string,
      query: { learnerId?: string | undefined; topicId?: string | undefined; status?: string | undefined },
    ): Promise<{ data: EntitlementView[] }> {
      const learnerId = readLearnerId(query.learnerId);
      if (query.status !== undefined && !STATUSES.includes(query.status as EntitlementStatusView)) {
        throw new EntitlementError(400, 'invalid_request', 'status must be one of active, expired, revoked');
      }
      const grants = await prisma.entitlement.findMany({
        where: {
          tenantId,
          learnerId,
          ...(query.topicId ? { topicId: query.topicId } : {}),
          ...(query.status ? { status: query.status === 'revoked' ? ('REVOKED' as const) : ('ACTIVE' as const) } : {}),
        },
        orderBy: { grantedAt: 'desc' },
      });
      const views = grants.map(toView);
      return { data: query.status === undefined ? views : views.filter((v) => v.status === query.status) };
    },

    async revoke(tenantId: string, id: string): Promise<EntitlementView> {
      const grant = await prisma.entitlement.findFirst({ where: { id, tenantId } });
      if (!grant) throw new EntitlementError(404, 'entitlement_not_found', 'Entitlement not found');
      if (grant.status === 'REVOKED') return toView(grant);
      const view = toView(
        await prisma.entitlement.update({ where: { id: grant.id }, data: { status: 'REVOKED', revokedAt: new Date() } }),
      );
      deps.events?.emit(tenantId, 'entitlement.revoked', { ...view });
      return view;
    },

    access,

    activeGrant,

    /** Access to the lesson an attempt was launched as; null when it wasn't launched as one. */
    async attemptAccess(tenantId: string, attemptId: string): Promise<LessonAccess | null> {
      const attempt = await prisma.attempt.findFirst({
        where: { id: attemptId, tenantId },
        select: { lessonId: true, learner: { select: { externalId: true } } },
      });
      if (!attempt?.lessonId) return null;
      return access(tenantId, attempt.learner.externalId, attempt.lessonId);
    },

    async check(tenantId: string, body: Body): Promise<LessonAccess> {
      const learnerId = readLearnerId(body?.learnerId);
      return access(tenantId, learnerId, readRequired(body?.lessonId, 'lessonId'));
    },

    /** The learner-facing tree: every lesson is listed, paid ones locked without an entitlement. */
    async outline(tenantId: string, topicId: string, learnerId: string | undefined): Promise<OutlineView> {
      const tree = await topics.get(tenantId, topicId);
      const entitled = learnerId ? (await activeGrant(tenantId, learnerId, tree.id)) !== null : false;
      return {
        ...tree,
        entitled,
        chapters: tree.chapters.map((chapter) => ({
          ...chapter,
          lessons: chapter.lessons.map((lesson) => ({
            ...lesson,
            locked: lesson.accessTier === 'paid' && !entitled,
          })),
        })),
      };
    },
  };
}

export type EntitlementService = ReturnType<typeof createEntitlementService>;

function statusOf(grant: Entitlement, now: Date): EntitlementStatusView {
  if (grant.status === 'REVOKED') return 'revoked';
  return grant.expiresAt && grant.expiresAt <= now ? 'expired' : 'active';
}

function readRequired(value: unknown, field: string): string {
  if (typeof value !== 'string' || value === '') {
    throw new EntitlementError(400, 'invalid_request', `${field} is required`);
  }
  return value;
}

function readLearnerId(value: unknown): string {
  const learnerId = typeof value === 'string' ? value.trim() : '';
  if (!learnerId || learnerId.length > MAX_LEARNER_ID) {
    throw new EntitlementError(400, 'invalid_request', `learnerId must be 1–${MAX_LEARNER_ID} characters`);
  }
  return learnerId;
}

function readSource(value: unknown): string {
  const source = typeof value === 'string' ? value.trim() : '';
  if (!source || source.length > MAX_SOURCE) {
    throw new EntitlementError(400, 'invalid_request', `source must be 1–${MAX_SOURCE} characters`);
  }
  return source;
}

function readExpiresAt(value: unknown): Date | null {
  if (value === undefined || value === null) return null;
  const date = typeof value === 'string' ? new Date(value) : null;
  if (!date || Number.isNaN(date.getTime()) || date <= new Date()) {
    throw new EntitlementError(400, 'invalid_request', 'expiresAt must be a future ISO 8601 date-time or null');
  }
  return date;
}

function toView(grant: Entitlement): EntitlementView {
  return {
    id: grant.id,
    learnerId: grant.learnerId,
    topicId: grant.topicId,
    status: statusOf(grant, new Date()),
    source: grant.source,
    grantedAt: grant.grantedAt.toISOString(),
    expiresAt: grant.expiresAt?.toISOString() ?? null,
    revokedAt: grant.revokedAt?.toISOString() ?? null,
  };
}
