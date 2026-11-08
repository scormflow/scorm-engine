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
  /** Mean of each learner's best completion: 100 once completed, else progress_measure. */
  avgCompletionPct: number;
  /** Learners holding a certificate that isn't revoked. */
  certificatesIssued: number;
}

export interface DispatchAnalytics extends DispatchMetrics {
  lessonId: string;
  groupId: string | null;
}

export interface DispatchGroupAnalytics {
  groupId: string;
  lessonId: string;
  totals: { portals: number; users: number; avgCompletionPct: number; certificatesIssued: number };
  /** Busiest portal first. */
  portals: DispatchMetrics[];
}

interface Tally {
  metrics: DispatchMetrics;
  completionSum: number;
}

export async function getDispatchAnalytics(
  tenantId: string,
  dispatchId: string,
  prisma: PrismaClient,
): Promise<DispatchAnalytics | null> {
  const dispatch = await prisma.dispatch.findFirst({
    where: { id: dispatchId, tenantId },
    select: { id: true, lessonId: true, groupId: true },
  });
  if (!dispatch) return null;
  const [tally] = await tallyDispatches(tenantId, [dispatch.id], prisma);
  return { ...tally!.metrics, lessonId: dispatch.lessonId, groupId: dispatch.groupId };
}

export async function getDispatchGroupAnalytics(
  tenantId: string,
  groupId: string,
  prisma: PrismaClient,
): Promise<DispatchGroupAnalytics | null> {
  const group = await prisma.dispatchGroup.findFirst({
    where: { id: groupId, tenantId },
    select: { id: true, lessonId: true },
  });
  if (!group) return null;
  const dispatches = await prisma.dispatch.findMany({ where: { groupId: group.id }, select: { id: true } });
  const tallies = await tallyDispatches(tenantId, dispatches.map((d) => d.id), prisma);

  const users = tallies.reduce((n, t) => n + t.metrics.users, 0);
  const completionSum = tallies.reduce((n, t) => n + t.completionSum, 0);
  return {
    groupId: group.id,
    lessonId: group.lessonId,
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

async function tallyDispatches(tenantId: string, dispatchIds: string[], prisma: PrismaClient): Promise<Tally[]> {
  const attempts = await prisma.attempt.findMany({
    where: { tenantId, dispatchId: { in: dispatchIds } },
    orderBy: { startedAt: 'asc' },
    select: { dispatchId: true, learnerId: true, portal: true, completionStatus: true, progressMeasure: true },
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

  return dispatchIds.map((dispatchId) => {
    const completion = new Map<string, number>();
    const launches = new Map<string, number>();
    for (const a of byDispatch.get(dispatchId)!) {
      const pctDone = a.completionStatus === 'COMPLETED' ? 100 : Math.min(a.progressMeasure ?? 0, 1) * 100;
      completion.set(a.learnerId, Math.max(completion.get(a.learnerId) ?? 0, pctDone));
      if (a.portal) launches.set(a.portal, (launches.get(a.portal) ?? 0) + 1);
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
