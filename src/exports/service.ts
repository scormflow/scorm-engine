/**
 * Flat, warehouse-shaped exports of the tenant's learning records.
 *
 * Each dataset is one table: a fixed column list (so a loader can create the
 * BigQuery / Snowflake / Redshift table up front) and rows paged by id. A
 * nightly job passes `since` = the start time of its previous run to pull only
 * rows created or changed after it, and follows `nextCursor` until it is null.
 */
import type { PrismaClient } from '../db/client.js';

export const EXPORT_DATASETS = ['attempts', 'interactions', 'certificates', 'statements'] as const;
export type ExportDataset = (typeof EXPORT_DATASETS)[number];

export const DEFAULT_EXPORT_LIMIT = 1000;
export const MAX_EXPORT_LIMIT = 10_000;

export type ExportColumnType = 'string' | 'integer' | 'number' | 'timestamp';

export interface ExportColumn {
  name: string;
  type: ExportColumnType;
}

export type ExportRow = Record<string, string | number | null>;

export interface ExportPage {
  dataset: ExportDataset;
  columns: ExportColumn[];
  rows: ExportRow[];
  /** Pass back as `cursor` for the next page; null on the last page. */
  nextCursor: string | null;
}

export interface ExportOptions {
  /** Only rows created or changed at or after this time. */
  since?: Date | undefined;
  /** The previous page's `nextCursor`. */
  cursor?: string | undefined;
  limit?: number | undefined;
}

const col = (name: string, type: ExportColumnType): ExportColumn => ({ name, type });

export const EXPORT_COLUMNS: Record<ExportDataset, ExportColumn[]> = {
  attempts: [
    col('id', 'string'),
    col('courseId', 'string'),
    col('scoId', 'string'),
    col('learnerId', 'string'),
    col('lessonId', 'string'),
    col('dispatchId', 'string'),
    col('portal', 'string'),
    col('courseVersionId', 'string'),
    col('status', 'string'),
    col('lessonStatus', 'string'),
    col('completionStatus', 'string'),
    col('successStatus', 'string'),
    col('scoreRaw', 'number'),
    col('scoreMin', 'number'),
    col('scoreMax', 'number'),
    col('scoreScaled', 'number'),
    col('progressMeasure', 'number'),
    col('sessionTimeSeconds', 'integer'),
    col('totalTimeSeconds', 'integer'),
    col('startedAt', 'timestamp'),
    col('lastCommitAt', 'timestamp'),
    col('finishedAt', 'timestamp'),
  ],
  interactions: [
    col('id', 'string'),
    col('attemptId', 'string'),
    col('courseId', 'string'),
    col('learnerId', 'string'),
    col('index', 'integer'),
    col('identifier', 'string'),
    col('type', 'string'),
    col('description', 'string'),
    col('learnerResponse', 'string'),
    col('correctResponse', 'string'),
    col('result', 'string'),
    col('weighting', 'number'),
    col('latencySeconds', 'number'),
    col('timestamp', 'timestamp'),
  ],
  certificates: [
    col('id', 'string'),
    col('serial', 'string'),
    col('attemptId', 'string'),
    col('courseId', 'string'),
    col('topicId', 'string'),
    col('learnerId', 'string'),
    col('learnerName', 'string'),
    col('courseTitle', 'string'),
    col('scorePercent', 'number'),
    col('completedAt', 'timestamp'),
    col('issuedAt', 'timestamp'),
    col('revokedAt', 'timestamp'),
    col('revokedReason', 'string'),
  ],
  statements: [
    col('id', 'string'),
    col('actor', 'string'),
    col('verbId', 'string'),
    col('objectType', 'string'),
    col('objectId', 'string'),
    col('registration', 'string'),
    col('voidsStatementId', 'string'),
    col('scoreScaled', 'number'),
    col('timestamp', 'timestamp'),
    col('stored', 'timestamp'),
    col('statement', 'string'),
  ],
};

export function isExportDataset(value: string): value is ExportDataset {
  return (EXPORT_DATASETS as readonly string[]).includes(value);
}

/** One page of a dataset, ordered by id. */
export async function exportDataset(
  tenantId: string,
  dataset: ExportDataset,
  prisma: PrismaClient,
  options: ExportOptions = {},
): Promise<ExportPage> {
  const limit = options.limit ?? DEFAULT_EXPORT_LIMIT;
  const page = { orderBy: { id: 'asc' as const }, take: limit + 1 };
  const after = options.cursor ? { id: { gt: options.cursor } } : {};
  const since = options.since;

  let rows: ExportRow[];
  if (dataset === 'attempts') {
    const found = (await prisma.attempt.findMany({
      ...page,
      where: {
        ...after,
        tenantId,
        ...(since
          ? { OR: [{ startedAt: { gte: since } }, { lastCommitAt: { gte: since } }, { finishedAt: { gte: since } }] }
          : {}),
      },
      include: { learner: { select: { externalId: true } }, sco: { select: { identifier: true } } },
    })) as any[];
    rows = found.map((a) => ({
      id: a.id,
      courseId: a.courseId,
      scoId: a.sco?.identifier ?? null,
      learnerId: a.learner?.externalId ?? null,
      lessonId: a.lessonId ?? null,
      dispatchId: a.dispatchId ?? null,
      portal: a.portal ?? null,
      courseVersionId: a.courseVersionId ?? null,
      status: a.status,
      lessonStatus: a.lessonStatus,
      completionStatus: a.completionStatus,
      successStatus: a.successStatus,
      scoreRaw: a.scoreRaw ?? null,
      scoreMin: a.scoreMin ?? null,
      scoreMax: a.scoreMax ?? null,
      scoreScaled: a.scoreScaled ?? null,
      progressMeasure: a.progressMeasure ?? null,
      sessionTimeSeconds: a.sessionTimeSeconds,
      totalTimeSeconds: a.totalTimeSeconds,
      startedAt: iso(a.startedAt),
      lastCommitAt: iso(a.lastCommitAt),
      finishedAt: iso(a.finishedAt),
    }));
  } else if (dataset === 'interactions') {
    const found = (await prisma.interaction.findMany({
      ...page,
      where: {
        ...after,
        attempt: { tenantId },
        ...(since ? { timestamp: { gte: since } } : {}),
      },
      include: { attempt: { select: { courseId: true, learner: { select: { externalId: true } } } } },
    })) as any[];
    rows = found.map((i) => ({
      id: i.id,
      attemptId: i.attemptId,
      courseId: i.attempt?.courseId ?? null,
      learnerId: i.attempt?.learner?.externalId ?? null,
      index: i.index,
      identifier: i.identifier,
      type: i.type ?? null,
      description: i.description ?? null,
      learnerResponse: i.learnerResponse ?? null,
      correctResponse: i.correctResponse ?? null,
      result: i.result ?? null,
      weighting: i.weighting ?? null,
      latencySeconds: i.latencySeconds ?? null,
      timestamp: iso(i.timestamp),
    }));
  } else if (dataset === 'statements') {
    // Statements are immutable; voiding one stores a new statement that names it
    // in voidsStatementId, so `stored` is the only change time.
    const found = (await prisma.xapiStatement.findMany({
      orderBy: { statementId: 'asc' },
      take: limit + 1,
      where: {
        ...(options.cursor ? { statementId: { gt: options.cursor } } : {}),
        tenantId,
        ...(since ? { stored: { gte: since } } : {}),
      },
    })) as any[];
    rows = found.map((s) => ({
      id: s.statementId,
      actor: s.actorIfi,
      verbId: s.verbId,
      objectType: s.objectType,
      objectId: s.objectId ?? null,
      registration: s.registration ?? null,
      voidsStatementId: s.voidsStatementId ?? null,
      scoreScaled: s.statement?.result?.score?.scaled ?? null,
      timestamp: iso(s.timestamp),
      stored: iso(s.stored),
      statement: JSON.stringify(s.statement),
    }));
  } else {
    const found = (await prisma.certificate.findMany({
      ...page,
      where: {
        ...after,
        tenantId,
        // A re-issue moves issuedAt forward, so it is picked up as a change too.
        ...(since ? { OR: [{ issuedAt: { gte: since } }, { revokedAt: { gte: since } }] } : {}),
      },
      include: { learner: { select: { externalId: true } } },
    })) as any[];
    rows = found.map((c) => ({
      id: c.id,
      serial: c.serial,
      attemptId: c.attemptId ?? null,
      courseId: c.courseId ?? null,
      topicId: c.topicId ?? null,
      learnerId: c.learner?.externalId ?? null,
      learnerName: c.learnerName,
      courseTitle: c.courseTitle,
      scorePercent: c.scorePercent ?? null,
      completedAt: iso(c.completedAt),
      issuedAt: iso(c.issuedAt),
      revokedAt: iso(c.revokedAt),
      revokedReason: c.revokedReason ?? null,
    }));
  }

  const hasMore = rows.length > limit;
  const out = rows.slice(0, limit);
  return {
    dataset,
    columns: EXPORT_COLUMNS[dataset],
    rows: out,
    nextCursor: hasMore ? (out.at(-1)!.id as string) : null,
  };
}

/** One JSON object per line. */
export function toNdjson(rows: ExportRow[]): string {
  return rows.map((r) => `${JSON.stringify(r)}\n`).join('');
}

/** RFC 4180 CSV with a header row; nulls are empty cells. */
export function toCsv(columns: ExportColumn[], rows: ExportRow[]): string {
  const lines = [columns.map((c) => c.name).join(','), ...rows.map((r) => columns.map((c) => csvCell(r[c.name])).join(','))];
  return `${lines.join('\n')}\n`;
}

// Unlike the AI call log CSV, cells are not formula-escaped: this file is for
// warehouse loaders, and a `'` prefix would corrupt negative scores.
function csvCell(value: string | number | null | undefined): string {
  if (value === null || value === undefined) return '';
  const s = String(value);
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

function iso(value: Date | string | null | undefined): string | null {
  if (value == null) return null;
  return value instanceof Date ? value.toISOString() : value;
}
