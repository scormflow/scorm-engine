import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';

import { buildApp } from '../../src/http/app.js';
import type { PrismaClient } from '../../src/db/client.js';
import { hashApiKey } from '../../src/auth/api-key.js';
import { createTestEnv } from '../helpers/test-env.js';
import { MemoryStorage } from '../helpers/memory-storage.js';

const TENANT = 'tenant_test';
const API_KEY = 'sk_test_exports';

/** Fake Prisma covering auth + two attempts for the export routes. */
function exportsPrisma() {
  const calls: any[] = [];
  const attempts = ['a1', 'a2'].map((id) => ({
    id,
    tenantId: TENANT,
    courseId: 'course_1',
    status: 'COMPLETED',
    lessonStatus: 'PASSED',
    completionStatus: 'COMPLETED',
    successStatus: 'PASSED',
    scoreScaled: -0.25,
    sessionTimeSeconds: 60,
    totalTimeSeconds: 60,
    startedAt: new Date('2026-11-01T09:00:00Z'),
    learner: { externalId: 'u1' },
    sco: { identifier: 'sco_main' },
  }));
  const client = {
    apiKey: {
      findUnique: async ({ where }: any) =>
        where.hashedKey === hashApiKey(API_KEY) ? { id: 'k1', tenantId: TENANT, revokedAt: null } : null,
    },
    attempt: {
      findMany: async (args: any) => {
        calls.push(args);
        return attempts.filter((a) => !args.where.id || a.id > args.where.id.gt).slice(0, args.take);
      },
    },
    xapiStatement: {
      findMany: async (args: any) => {
        calls.push(args);
        return [
          {
            tenantId: TENANT,
            statementId: 's1',
            actorIfi: 'mbox:mailto:ada@example.com',
            verbId: 'http://adlnet.gov/expapi/verbs/completed',
            objectType: 'Activity',
            objectId: 'https://example.com/course',
            statement: { id: 's1', verb: { id: 'http://adlnet.gov/expapi/verbs/completed' } },
            timestamp: new Date('2026-11-01T00:00:00Z'),
            stored: new Date('2026-11-01T00:00:01Z'),
          },
        ];
      },
    },
  } as unknown as PrismaClient;
  return { client, calls };
}

describe('export routes', () => {
  let app: FastifyInstance;
  let calls: any[];
  const auth = { 'x-api-key': API_KEY };

  beforeEach(async () => {
    const fake = exportsPrisma();
    calls = fake.calls;
    app = await buildApp({ env: createTestEnv(), prisma: fake.client, storage: new MemoryStorage() });
    await app.ready();
  });

  afterEach(async () => {
    await app.close();
  });

  it('requires authentication', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/v1/exports/attempts' });
    expect(res.statusCode).toBe(401);
  });

  it('lists the datasets with their columns', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/v1/exports', headers: auth });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.data.map((d: any) => d.dataset)).toEqual(['attempts', 'interactions', 'certificates', 'statements']);
    expect(body.data[0].columns).toContainEqual({ name: 'startedAt', type: 'timestamp' });
  });

  it('streams NDJSON by default with the next cursor in a header', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/v1/exports/attempts?limit=1', headers: auth });
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toContain('application/x-ndjson');
    expect(res.headers['content-disposition']).toBe('attachment; filename="attempts.ndjson"');
    expect(res.headers['x-next-cursor']).toBe('a1');
    const lines = res.body.trim().split('\n').map((l) => JSON.parse(l));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ id: 'a1', learnerId: 'u1', scoId: 'sco_main' });

    const next = await app.inject({ method: 'GET', url: '/api/v1/exports/attempts?limit=1&cursor=a1', headers: auth });
    expect(next.body.trim().split('\n').map((l) => JSON.parse(l).id)).toEqual(['a2']);
    expect(next.headers['x-next-cursor']).toBe('');
  });

  it('returns CSV with a header row and passes since through', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/exports/attempts?format=csv&since=2026-11-01T00:00:00Z',
      headers: auth,
    });
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toContain('text/csv');
    const [header, first] = res.body.split('\n');
    expect(header!.startsWith('id,courseId,scoId,learnerId,')).toBe(true);
    expect(first).toContain(',-0.25,');
    expect(calls[0].where.OR[0].startedAt.gte).toEqual(new Date('2026-11-01T00:00:00Z'));
  });

  it('exports xAPI statements as CSV with the statement JSON quoted in one cell', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/exports/statements?format=csv&since=2026-11-01T00:00:00Z',
      headers: auth,
    });
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-disposition']).toBe('attachment; filename="statements.csv"');
    const [header, first] = res.body.split('\n');
    expect(header).toBe('id,actor,verbId,objectType,objectId,registration,voidsStatementId,scoreScaled,timestamp,stored,statement');
    expect(first).toBe(
      's1,mbox:mailto:ada@example.com,http://adlnet.gov/expapi/verbs/completed,Activity,https://example.com/course,,,,' +
        '2026-11-01T00:00:00.000Z,2026-11-01T00:00:01.000Z,"{""id"":""s1"",""verb"":{""id"":""http://adlnet.gov/expapi/verbs/completed""}}"',
    );
    expect(calls[0].where).toEqual({ tenantId: TENANT, stored: { gte: new Date('2026-11-01T00:00:00Z') } });
  });

  it('404s an unknown dataset', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/v1/exports/learners', headers: auth });
    expect(res.statusCode).toBe(404);
    expect(res.json().code).toBe('dataset_not_found');
  });

  it('rejects a bad format, since or limit', async () => {
    for (const query of ['format=json', 'since=yesterday', 'limit=0', 'limit=10001', 'limit=2.5']) {
      const res = await app.inject({ method: 'GET', url: `/api/v1/exports/attempts?${query}`, headers: auth });
      expect(res.statusCode).toBe(400);
      expect(res.json().code).toBe('invalid_request');
    }
    expect(calls).toHaveLength(0);
  });
});
