import { describe, expect, it } from 'vitest';

import type { PrismaClient } from '../../src/db/client.js';
import { EXPORT_COLUMNS, exportDataset, toCsv, toNdjson } from '../../src/exports/service.js';

type Row = Record<string, any>;

/** Matches the where clauses exports/service.ts sends: id cursor, tenant, `since` (gte / OR of gte). */
function matches(row: Row, where: Row): boolean {
  return Object.entries(where).every(([field, cond]) => {
    if (field === 'OR') return (cond as Row[]).some((c) => matches(row, c));
    if (field === 'attempt') return matches(row.attempt, cond);
    if (cond && typeof cond === 'object' && 'gt' in cond) return row[field] > cond.gt;
    if (cond && typeof cond === 'object' && 'gte' in cond) return row[field] != null && row[field] >= cond.gte;
    return row[field] === cond;
  });
}

function exportsPrisma(tables: { attempts?: Row[]; interactions?: Row[]; certificates?: Row[]; statements?: Row[] }) {
  const calls: any[] = [];
  const table = (rows: Row[] = [], key = 'id') => ({
    findMany: async (args: any) => {
      calls.push(args);
      return rows
        .filter((r) => matches(r, args.where))
        .sort((a, b) => (a[key] < b[key] ? -1 : 1))
        .slice(0, args.take);
    },
  });
  const prisma = {
    attempt: table(tables.attempts),
    interaction: table(tables.interactions),
    certificate: table(tables.certificates),
    xapiStatement: table(tables.statements, 'statementId'),
  } as unknown as PrismaClient;
  return { prisma, calls };
}

const attempt = (id: string, over: Row = {}): Row => ({
  id,
  tenantId: 't1',
  courseId: 'c1',
  lessonId: null,
  dispatchId: null,
  portal: null,
  courseVersionId: null,
  status: 'IN_PROGRESS',
  lessonStatus: 'INCOMPLETE',
  completionStatus: 'INCOMPLETE',
  successStatus: 'UNKNOWN',
  scoreRaw: null,
  scoreMin: null,
  scoreMax: null,
  scoreScaled: null,
  progressMeasure: null,
  sessionTimeSeconds: 0,
  totalTimeSeconds: 0,
  startedAt: new Date('2026-11-01T09:00:00Z'),
  lastCommitAt: null,
  finishedAt: null,
  learner: { externalId: 'u1' },
  sco: { identifier: 'sco_main' },
  ...over,
});

describe('exportDataset', () => {
  it('flattens attempts with public learner and SCO ids, one column per row key', async () => {
    const { prisma } = exportsPrisma({
      attempts: [
        attempt('a1', {
          status: 'COMPLETED',
          successStatus: 'PASSED',
          scoreRaw: 90,
          scoreScaled: 0.9,
          finishedAt: new Date('2026-11-02T10:00:00Z'),
        }),
        attempt('a2', { tenantId: 't2' }),
      ],
    });
    const page = await exportDataset('t1', 'attempts', prisma);
    expect(page.rows).toHaveLength(1);
    expect(page.rows[0]).toMatchObject({
      id: 'a1',
      learnerId: 'u1',
      scoId: 'sco_main',
      status: 'COMPLETED',
      scoreScaled: 0.9,
      startedAt: '2026-11-01T09:00:00.000Z',
      finishedAt: '2026-11-02T10:00:00.000Z',
      lastCommitAt: null,
    });
    expect(Object.keys(page.rows[0]!)).toEqual(EXPORT_COLUMNS.attempts.map((c) => c.name));
    expect(page.nextCursor).toBeNull();
  });

  it('pages by id and resumes after the cursor', async () => {
    const { prisma } = exportsPrisma({ attempts: [attempt('a3'), attempt('a1'), attempt('a2')] });
    const first = await exportDataset('t1', 'attempts', prisma, { limit: 2 });
    expect(first.rows.map((r) => r.id)).toEqual(['a1', 'a2']);
    expect(first.nextCursor).toBe('a2');

    const second = await exportDataset('t1', 'attempts', prisma, { limit: 2, cursor: first.nextCursor! });
    expect(second.rows.map((r) => r.id)).toEqual(['a3']);
    expect(second.nextCursor).toBeNull();
  });

  it('with since, returns attempts started, committed or finished after it', async () => {
    const since = new Date('2026-11-10T00:00:00Z');
    const { prisma } = exportsPrisma({
      attempts: [
        attempt('old'),
        attempt('committed', { lastCommitAt: new Date('2026-11-12T00:00:00Z') }),
        attempt('finished', { finishedAt: new Date('2026-11-10T00:00:00Z') }),
        attempt('started', { startedAt: new Date('2026-11-11T00:00:00Z') }),
      ],
    });
    const page = await exportDataset('t1', 'attempts', prisma, { since });
    expect(page.rows.map((r) => r.id)).toEqual(['committed', 'finished', 'started']);
  });

  it('scopes interactions through their attempt and denormalizes course and learner', async () => {
    const { prisma, calls } = exportsPrisma({
      interactions: [
        {
          id: 'i1',
          attemptId: 'a1',
          index: 0,
          identifier: 'q1',
          type: 'choice',
          learnerResponse: 'b',
          correctResponse: 'a',
          result: 'incorrect',
          weighting: 1,
          latencySeconds: 4.5,
          description: null,
          timestamp: new Date('2026-11-03T00:00:00Z'),
          attempt: { tenantId: 't1', courseId: 'c1', learner: { externalId: 'u1' } },
        },
        {
          id: 'i2',
          attemptId: 'x',
          index: 0,
          identifier: 'q1',
          timestamp: new Date('2026-11-03T00:00:00Z'),
          attempt: { tenantId: 't2', courseId: 'c9', learner: { externalId: 'u9' } },
        },
      ],
    });
    const page = await exportDataset('t1', 'interactions', prisma);
    expect(calls[0].where.attempt).toEqual({ tenantId: 't1' });
    expect(page.rows).toEqual([
      {
        id: 'i1',
        attemptId: 'a1',
        courseId: 'c1',
        learnerId: 'u1',
        index: 0,
        identifier: 'q1',
        type: 'choice',
        description: null,
        learnerResponse: 'b',
        correctResponse: 'a',
        result: 'incorrect',
        weighting: 1,
        latencySeconds: 4.5,
        timestamp: '2026-11-03T00:00:00.000Z',
      },
    ]);
  });

  it('with since, picks up certificates revoked after it', async () => {
    const cert = (id: string, over: Row = {}): Row => ({
      id,
      tenantId: 't1',
      serial: `S-${id}`,
      attemptId: null,
      courseId: null,
      topicId: 'topic_1',
      learnerName: 'Ada',
      courseTitle: 'Safety',
      scorePercent: null,
      completedAt: new Date('2026-11-01T00:00:00Z'),
      issuedAt: new Date('2026-11-01T00:00:00Z'),
      revokedAt: null,
      revokedReason: null,
      learner: { externalId: 'u1' },
      ...over,
    });
    const { prisma } = exportsPrisma({
      certificates: [
        cert('c1'),
        cert('c2', { revokedAt: new Date('2026-11-15T00:00:00Z'), revokedReason: 'duplicate' }),
      ],
    });
    const page = await exportDataset('t1', 'certificates', prisma, { since: new Date('2026-11-10T00:00:00Z') });
    expect(page.rows).toHaveLength(1);
    expect(page.rows[0]).toMatchObject({
      id: 'c2',
      topicId: 'topic_1',
      attemptId: null,
      learnerId: 'u1',
      revokedAt: '2026-11-15T00:00:00.000Z',
      revokedReason: 'duplicate',
    });
  });

  it('exports xAPI statements keyed by statement id, stored after since, with the raw statement', async () => {
    const statement = (statementId: string, over: Row = {}): Row => ({
      tenantId: 't1',
      statementId,
      actorIfi: 'mbox:mailto:ada@example.com',
      verbId: 'http://adlnet.gov/expapi/verbs/passed',
      objectType: 'Activity',
      objectId: 'https://example.com/course',
      registration: null,
      voidsStatementId: null,
      statement: { id: statementId, result: { score: { scaled: 0.8 } } },
      timestamp: new Date('2026-11-01T00:00:00Z'),
      stored: new Date('2026-11-12T00:00:00Z'),
      ...over,
    });
    const { prisma } = exportsPrisma({
      statements: [
        statement('s3', {
          verbId: 'http://adlnet.gov/expapi/verbs/voided',
          objectType: 'StatementRef',
          objectId: 's1',
          voidsStatementId: 's1',
          statement: { id: 's3' },
        }),
        statement('s1'),
        statement('s2', { stored: new Date('2026-11-01T00:00:00Z') }),
        statement('s4', { tenantId: 't2' }),
      ],
    });
    const page = await exportDataset('t1', 'statements', prisma, {
      since: new Date('2026-11-10T00:00:00Z'),
      limit: 1,
    });
    expect(page.rows).toEqual([
      {
        id: 's1',
        actor: 'mbox:mailto:ada@example.com',
        verbId: 'http://adlnet.gov/expapi/verbs/passed',
        objectType: 'Activity',
        objectId: 'https://example.com/course',
        registration: null,
        voidsStatementId: null,
        scoreScaled: 0.8,
        timestamp: '2026-11-01T00:00:00.000Z',
        stored: '2026-11-12T00:00:00.000Z',
        statement: '{"id":"s1","result":{"score":{"scaled":0.8}}}',
      },
    ]);
    expect(page.nextCursor).toBe('s1');

    const next = await exportDataset('t1', 'statements', prisma, {
      since: new Date('2026-11-10T00:00:00Z'),
      cursor: 's1',
    });
    expect(next.rows).toMatchObject([{ id: 's3', voidsStatementId: 's1', scoreScaled: null }]);
    expect(next.nextCursor).toBeNull();
  });
});

describe('toCsv / toNdjson', () => {
  const columns = [
    { name: 'id', type: 'string' as const },
    { name: 'note', type: 'string' as const },
    { name: 'score', type: 'number' as const },
  ];

  it('quotes CSV cells that need it, leaves negatives unescaped and nulls empty', () => {
    const csv = toCsv(columns, [
      { id: 'a1', note: 'said "hi", left', score: -0.5 },
      { id: 'a2', note: null, score: null },
    ]);
    expect(csv).toBe('id,note,score\na1,"said ""hi"", left",-0.5\na2,,\n');
  });

  it('writes a header-only CSV and an empty NDJSON body for no rows', () => {
    expect(toCsv(columns, [])).toBe('id,note,score\n');
    expect(toNdjson([])).toBe('');
  });

  it('writes one JSON object per line', () => {
    expect(toNdjson([{ id: 'a1', score: 1 }, { id: 'a2', score: null }])).toBe(
      '{"id":"a1","score":1}\n{"id":"a2","score":null}\n',
    );
  });
});
