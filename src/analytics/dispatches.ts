/**
 * Cross-portal reporting for SCORM dispatches: one dispatch is one external
 * portal, and a dispatch group rolls its portals up into totals plus a
 * leaderboard.
 */
import type { PrismaClient } from '../db/client.js';

export interface DispatchMetrics {
  dispatchId: string;
  /** The hostname most launches came from; null until a launch reports one. */
  portal: string | null;
  /** Distinct learners who launched through the dispatch. */
  users: number;
  /**
   * Mean of each learner's best completion: 100 once completed, else
   * progress_measure. In a topic or chapter dispatch a learner's completion is
   * averaged over its courses.
   */
  avgCompletionPct: number;
  /** Learners holding a certificate that isn't revoked. */
  certificatesIssued: number;
}

export interface DispatchAnalytics extends DispatchMetrics {
  lessonId: string | null;
  chapterId: string | null;
  topicId: string | null;
  groupId: string | null;
}

export interface DispatchGroupAnalytics {
  groupId: string;
  lessonId: string | null;
  chapterId: string | null;
  topicId: string | null;
  totals: { portals: number; users: number; avgCompletionPct: number; certificatesIssued: number };
  /** Busiest portal first. */
  portals: DispatchMetrics[];
}

interface Tally {
  metrics: DispatchMetrics;
  completionSum: number;
}

const CHAPTER_COURSES = { select: { lessons: { select: { courseId: true } } } } as const;
const TOPIC_COURSES = { select: { chapters: CHAPTER_COURSES } } as const;

type ChapterCourses = { lessons: Array<{ courseId: string }> };

/** How many courses a learner of a dispatch can complete: 1, or a topic's or chapter's. */
function courseCount(topic: { chapters: ChapterCourses[] } | null, chapter: ChapterCourses | null = null): number {
  const chapters = topic?.chapters ?? (chapter ? [chapter] : null);
  return chapters ? new Set(chapters.flatMap((c) => c.lessons.map((l) => l.courseId))).size : 1;
}

export async function getDispatchAnalytics(
  tenantId: string,
  dispatchId: string,
  prisma: PrismaClient,
): Promise<DispatchAnalytics | null> {
  const dispatch = await prisma.dispatch.findFirst({
    where: { id: dispatchId, tenantId },
    select: {
      id: true,
      lessonId: true,
      chapterId: true,
      groupId: true,
      topicId: true,
      chapter: CHAPTER_COURSES,
      topic: TOPIC_COURSES,
    },
  });
  if (!dispatch) return null;
  const courses = courseCount(dispatch.topic, dispatch.chapter);
  const [tally] = await tallyDispatches(tenantId, [{ id: dispatch.id, courses }], prisma);
  return {
    ...tally!.metrics,
    lessonId: dispatch.lessonId,
    chapterId: dispatch.chapterId,
    topicId: dispatch.topicId,
    groupId: dispatch.groupId,
  };
}

export async function getDispatchGroupAnalytics(
  tenantId: string,
  groupId: string,
  prisma: PrismaClient,
): Promise<DispatchGroupAnalytics | null> {
  const group = await prisma.dispatchGroup.findFirst({
    where: { id: groupId, tenantId },
    select: {
      id: true,
      lessonId: true,
      chapterId: true,
      topicId: true,
      chapter: CHAPTER_COURSES,
      topic: TOPIC_COURSES,
    },
  });
  if (!group) return null;
  const courses = courseCount(group.topic, group.chapter);
  const dispatches = await prisma.dispatch.findMany({ where: { groupId: group.id }, select: { id: true } });
  const tallies = await tallyDispatches(tenantId, dispatches.map((d) => ({ id: d.id, courses })), prisma);

  const users = tallies.reduce((n, t) => n + t.metrics.users, 0);
  const completionSum = tallies.reduce((n, t) => n + t.completionSum, 0);
  return {
    groupId: group.id,
    lessonId: group.lessonId,
    chapterId: group.chapterId,
    topicId: group.topicId,
    totals: {
      portals: tallies.length,
      users,
      avgCompletionPct: users > 0 ? pct(completionSum / users) : 0,
      certificatesIssued: tallies.reduce((n, t) => n + t.metrics.certificatesIssued, 0),
    },
    portals: tallies
      .map((t) => t.metrics)
      .sort((a, b) => b.users - a.users || b.avgCompletionPct - a.avgCompletionPct),
  };
}

/** `courses` is how many courses a learner of the dispatch can complete: 1, or a topic's or chapter's. */
async function tallyDispatches(
  tenantId: string,
  dispatches: Array<{ id: string; courses: number }>,
  prisma: PrismaClient,
): Promise<Tally[]> {
  const dispatchIds = dispatches.map((d) => d.id);
  const attempts = await prisma.attempt.findMany({
    where: { tenantId, dispatchId: { in: dispatchIds } },
    orderBy: { startedAt: 'asc' },
    select: {
      dispatchId: true,
      learnerId: true,
      courseId: true,
      portal: true,
      completionStatus: true,
      progressMeasure: true,
    },
  });
  // Dispatched learners are scoped to their dispatch, so any certificate they
  // hold was earned through it.
  const certified = new Set(
    (
      await prisma.certificate.findMany({
        where: { tenantId, learnerId: { in: [...new Set(attempts.map((a) => a.learnerId))] }, revokedAt: null },
        select: { learnerId: true },
      })
    ).map((c) => c.learnerId),
  );

  const byDispatch = new Map<string, typeof attempts>(dispatchIds.map((id) => [id, []]));
  for (const attempt of attempts) byDispatch.get(attempt.dispatchId!)!.push(attempt);

  return dispatches.map(({ id: dispatchId, courses }) => {
    const best = new Map<string, number>();
    const launches = new Map<string, number>();
    for (const a of byDispatch.get(dispatchId)!) {
      const pctDone = a.completionStatus === 'COMPLETED' ? 100 : Math.min(a.progressMeasure ?? 0, 1) * 100;
      const key = `${a.learnerId}\n${a.courseId}`;
      best.set(key, Math.max(best.get(key) ?? 0, pctDone));
      if (a.portal) launches.set(a.portal, (launches.get(a.portal) ?? 0) + 1);
    }
    const completion = new Map<string, number>();
    for (const [key, pctDone] of best) {
      const learnerId = key.slice(0, key.indexOf('\n'));
      // Capped: a course dropped from the topic or chapter still has its attempts.
      completion.set(learnerId, Math.min(100, (completion.get(learnerId) ?? 0) + pctDone / Math.max(courses, 1)));
    }
    const completionSum = [...completion.values()].reduce((n, v) => n + v, 0);
    let portal: string | null = null;
    for (const [host, count] of launches) if (portal === null || count > launches.get(portal)!) portal = host;
    return {
      completionSum,
      metrics: {
        dispatchId,
        portal,
        users: completion.size,
        avgCompletionPct: completion.size > 0 ? pct(completionSum / completion.size) : 0,
        certificatesIssued: [...completion.keys()].filter((id) => certified.has(id)).length,
      },
    };
  });
}

/** Round a percentage to one decimal place. */
function pct(value: number): number {
  return Math.round(value * 10) / 10;
}
