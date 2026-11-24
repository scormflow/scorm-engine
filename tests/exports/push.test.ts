import { describe, expect, it } from 'vitest';

import type { PrismaClient } from '../../src/db/client.js';
import { pushExport } from '../../src/exports/push.js';
import { MemoryStorage } from '../helpers/memory-storage.js';

const NOW = new Date('2026-11-24T01:02:03.456Z');
const PREFIX = 'tenants/t1/exports/attempts/2026-11-24T01-02-03-456Z';

/** `count` attempts a00000…, paged by id like Prisma would. */
function attemptsPrisma(count: number) {
  const calls: any[] = [];
  const attempts = Array.from({ length: count }, (_, i) => ({
    id: `a${String(i).padStart(5, '0')}`,
    courseId: 'c1',
    status: 'COMPLETED',
    sessionTimeSeconds: 0,
    totalTimeSeconds: 0,
    startedAt: new Date('2026-11-01T00:00:00Z'),
    learner: { externalId: 'u1' },
    sco: { identifier: 'sco_main' },
  }));
  const prisma = {
    attempt: {
      findMany: async (args: any) => {
        calls.push(args);
        return attempts.filter((a) => !args.where.id || a.id > args.where.id.gt).slice(0, args.take);
      },
    },
  } as unknown as PrismaClient;
  return { prisma, calls };
}

describe('pushExport', () => {
  it('writes one part file per 10 000 rows under a run prefix and reports runAt for the next since', async () => {
    const { prisma, calls } = attemptsPrisma(10_001);
    const storage = new MemoryStorage();
    const since = new Date('2026-11-23T00:00:00Z');
    const push = await pushExport('t1', 'attempts', prisma, storage, { since, now: NOW });

    expect(push).toEqual({
      dataset: 'attempts',
      format: 'ndjson',
      since: '2026-11-23T00:00:00.000Z',
      runAt: '2026-11-24T01:02:03.456Z',
      prefix: PREFIX,
      rows: 10_001,
      files: [
        { key: `${PREFIX}/part-00000.ndjson`, rows: 10_000, bytes: storage.files.get(`${PREFIX}/part-00000.ndjson`)!.length },
        { key: `${PREFIX}/part-00001.ndjson`, rows: 1, bytes: storage.files.get(`${PREFIX}/part-00001.ndjson`)!.length },
      ],
    });
    expect(calls.map((c) => c.where.id?.gt ?? null)).toEqual([null, 'a09999']);
    expect(calls[0].where.OR[0].startedAt.gte).toEqual(since);
    const last = storage.files.get(`${PREFIX}/part-00001.ndjson`)!.toString();
    expect(JSON.parse(last)).toMatchObject({ id: 'a10000', learnerId: 'u1', scoId: 'sco_main' });
  });

  it('writes CSV parts with a header row each', async () => {
    const { prisma } = attemptsPrisma(2);
    const storage = new MemoryStorage();
    const push = await pushExport('t1', 'attempts', prisma, storage, { format: 'csv', now: NOW });

    expect(push.files.map((f) => f.key)).toEqual([`${PREFIX}/part-00000.csv`]);
    const lines = storage.files.get(`${PREFIX}/part-00000.csv`)!.toString().trim().split('\n');
    expect(lines).toHaveLength(3);
    expect(lines[0]!.startsWith('id,courseId,scoId,learnerId,')).toBe(true);
  });

  it('writes Parquet parts that each carry their own schema footer', async () => {
    const { prisma } = attemptsPrisma(10_001);
    const storage = new MemoryStorage();
    const push = await pushExport('t1', 'attempts', prisma, storage, { format: 'parquet', now: NOW });

    expect(push.files.map((f) => [f.key, f.rows])).toEqual([
      [`${PREFIX}/part-00000.parquet`, 10_000],
      [`${PREFIX}/part-00001.parquet`, 1],
    ]);
    for (const f of push.files) {
      const file = storage.files.get(f.key)!;
      expect(file.length).toBe(f.bytes);
      expect(file.subarray(0, 4).toString()).toBe('PAR1');
      expect(file.subarray(-4).toString()).toBe('PAR1');
    }
  });

  it('writes nothing when no rows changed since the last run', async () => {
    const { prisma } = attemptsPrisma(0);
    const storage = new MemoryStorage();
    const push = await pushExport('t1', 'attempts', prisma, storage, { now: NOW });

    expect(push).toMatchObject({ rows: 0, files: [], since: null });
    expect(storage.files.size).toBe(0);
  });
});
