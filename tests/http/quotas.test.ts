/**
 * Per-tenant quotas: the usage counters and alert thresholds on their own, then
 * enforcement through the real app (uploads, publishes, attempt starts) and the
 * `GET /usage` report.
 */
import { afterEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';

import { buildApp } from '../../src/http/app.js';
import type { Env } from '../../src/config/env.js';
import { QuotaExceededError, TenantQuotas, type QuotaLimitsResolver } from '../../src/quotas/index.js';
import type { WebhookDispatcher } from '../../src/webhooks/index.js';
import { createTestEnv } from '../helpers/test-env.js';
import { MemoryStorage } from '../helpers/memory-storage.js';
import { createMemoryDb, type MemoryDb } from '../helpers/memory-db.js';
import { buildScormZip } from '../helpers/scorm-fixture.js';

const TENANT = 'tenant_quotas';
const API_KEY = 'sk_test_quotas';
const apiKey = { 'x-api-key': API_KEY };

function multipart(zip: Buffer) {
  const boundary = '----quotas-boundary';
  return {
    payload: Buffer.concat([
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="course.zip"\r\n` +
          'Content-Type: application/zip\r\n\r\n',
      ),
      zip,
      Buffer.from(`\r\n--${boundary}--\r\n`),
    ]),
    headers: { ...apiKey, 'content-type': `multipart/form-data; boundary=${boundary}` },
  };
}

describe('TenantQuotas', () => {
  const NOW = new Date('2026-10-15T12:00:00Z');

  function setup(defaults: ConstructorParameters<typeof TenantQuotas>[0]['defaults'], limitsFor?: QuotaLimitsResolver) {
    const db = createMemoryDb({ tenantId: TENANT, apiKey: API_KEY });
    const alerts: Array<{ tenantId: string; data: Record<string, unknown> }> = [];
    const quotas = new TenantQuotas({
      prisma: db.prisma,
      defaults,
      limitsFor,
      alertThreshold: 0.5,
      events: { emit: (tenantId, _type, data) => alerts.push({ tenantId, data }) },
      now: () => NOW,
    });
    return { db, quotas, alerts };
  }

  it('merges per-tenant limits over the defaults and treats 0 as unlimited', async () => {
    const { quotas } = setup({ courses: 5, learners: 100 }, (tenantId) =>
      tenantId === 'enterprise' ? { courses: 0, attemptsPerMonth: 50 } : undefined,
    );

    expect(await quotas.limits('starter')).toEqual({ courses: 5, learners: 100 });
    expect(await quotas.limits('enterprise')).toEqual({ courses: 0, learners: 100, attemptsPerMonth: 50 });
    await expect(quotas.reserve('enterprise', 'courses', 1_000)).resolves.toBeUndefined();
    expect(quotas.enabled).toBe(true);
    expect(setup({ courses: 0 }).quotas.enabled).toBe(false);
  });

  it('counts only this calendar month (UTC) against attemptsPerMonth', async () => {
    const { db, quotas } = setup({ attemptsPerMonth: 2 });
    db.tables.attempts.push(
      { id: 'a1', tenantId: TENANT, startedAt: new Date('2026-09-30T23:59:59Z') },
      { id: 'a2', tenantId: TENANT, startedAt: new Date('2026-10-01T00:00:00Z') },
      { id: 'a3', tenantId: 'someone_else', startedAt: new Date('2026-10-02T00:00:00Z') },
    );

    await quotas.reserve(TENANT, 'attemptsPerMonth');
    db.tables.attempts.push({ id: 'a4', tenantId: TENANT, startedAt: NOW });
    const err = await quotas.reserve(TENANT, 'attemptsPerMonth').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(QuotaExceededError);
    expect((err as QuotaExceededError).details).toEqual({ resource: 'attemptsPerMonth', limit: 2, used: 2, requested: 1 });

    const usage = await quotas.usage(TENANT);
    expect(usage.period).toEqual({ start: '2026-10-01T00:00:00.000Z', end: '2026-11-01T00:00:00.000Z' });
    expect(usage.quotas.attemptsPerMonth).toEqual({ used: 2, limit: 2 });
    expect(usage.quotas.courses).toEqual({ used: 0, limit: null });
  });

  it('sums storage over every release and refuses an upload that would not fit', async () => {
    const { db, quotas } = setup({ storageBytes: 1_000 });
    db.tables.courseVersions.push(
      { id: 'v1', tenantId: TENANT, sizeBytes: 400n },
      { id: 'v2', tenantId: TENANT, sizeBytes: 300n },
    );

    await expect(quotas.reserve(TENANT, 'storageBytes', 300)).resolves.toBeUndefined();
    await expect(quotas.reserve(TENANT, 'storageBytes', 301)).rejects.toMatchObject({
      code: 'quota_exceeded',
      status: 403,
      message: 'Storage quota exceeded: 700 of 1000 bytes used, this upload needs 301 more',
    });
  });

  it('alerts once when crossing the threshold and once when the quota fills', async () => {
    const { db, quotas, alerts } = setup({ courses: 4 });
    const add = async () => {
      await quotas.reserve(TENANT, 'courses');
      db.tables.courses.push({ id: `c${db.tables.courses.length}`, tenantId: TENANT });
    };

    await add();
    expect(alerts).toEqual([]);
    await add();
    await add();
    await add();
    expect(alerts.map((a) => a.data)).toEqual([
      { level: 'threshold', resource: 'courses', used: 2, limit: 4, alertThreshold: 0.5 },
      { level: 'exhausted', resource: 'courses', used: 4, limit: 4, alertThreshold: 0.5 },
    ]);
    await expect(quotas.reserve(TENANT, 'courses')).rejects.toBeInstanceOf(QuotaExceededError);
    expect(alerts).toHaveLength(2);
  });
});

describe('quota enforcement', () => {
  let app: FastifyInstance;
  let db: MemoryDb;
  let storage: MemoryStorage;
  let events: Array<{ type: string; data: Record<string, any> }>;

  async function start(env: Partial<Env> = {}, quotaLimitsFor?: QuotaLimitsResolver) {
    db = createMemoryDb({ tenantId: TENANT, apiKey: API_KEY });
    storage = new MemoryStorage();
    events = [];
    const webhooks = {
      enqueue: async ({ type, data }: { type: string; data: Record<string, any> }) => events.push({ type, data }),
      start: () => undefined,
      stop: async () => undefined,
    } as unknown as WebhookDispatcher;
    app = await buildApp({ env: createTestEnv(env), prisma: db.prisma, storage, webhooks, quotaLimitsFor });
    await app.ready();
  }

  afterEach(async () => {
    await app.close();
  });

  const upload = () => app.inject({ method: 'POST', url: '/api/v1/courses', ...multipart(buildScormZip()) });

  const startAttempt = (courseId: string, learnerId: string, extra: Record<string, unknown> = {}) =>
    app.inject({
      method: 'POST',
      url: `/api/v1/courses/${courseId}/attempts`,
      payload: { learnerId, ...extra },
      headers: apiKey,
    });

  it('refuses a course upload past QUOTA_MAX_COURSES with 403 quota_exceeded', async () => {
    await start({ QUOTA_MAX_COURSES: 1 });
    expect((await upload()).statusCode).toBe(201);

    const res = await upload();
    expect(res.statusCode).toBe(403);
    expect(res.json()).toEqual({
      code: 'quota_exceeded',
      message: 'Quota for courses reached (1 of 1)',
      details: { resource: 'courses', limit: 1, used: 1, requested: 1 },
    });
    expect(db.tables.courses).toHaveLength(1);
    expect(events.find((e) => e.type === 'tenant.quota.alert')?.data).toMatchObject({ level: 'exhausted', resource: 'courses' });
  });

  it('frees a course slot when a course is deleted', async () => {
    await start({ QUOTA_MAX_COURSES: 1 });
    const first = (await upload()).json();
    expect((await upload()).statusCode).toBe(403);

    await app.inject({ method: 'DELETE', url: `/api/v1/courses/${first.id}`, headers: apiKey });
    expect((await upload()).statusCode).toBe(201);
  });

  it('removes extracted files when an upload or publish does not fit the storage quota', async () => {
    let storageBytes = 1;
    await start({}, () => ({ storageBytes }));

    expect((await upload()).statusCode).toBe(403);
    expect(storage.files.size).toBe(0);
    expect(db.tables.courses).toHaveLength(0);

    storageBytes = 1_000_000;
    const course = (await upload()).json();
    const stored = storage.files.size;
    storageBytes = Number(db.tables.courseVersions[0]!.sizeBytes) + 1;

    const publish = await app.inject({
      method: 'POST',
      url: `/api/v1/courses/${course.id}/versions`,
      ...multipart(buildScormZip({ extraFiles: [{ path: 'v2.js', content: 'v2();' }] })),
    });
    expect(publish.statusCode).toBe(403);
    expect(publish.json()).toMatchObject({ code: 'quota_exceeded', details: { resource: 'storageBytes' } });
    expect(storage.files.size).toBe(stored);
    expect(db.tables.courseVersions).toHaveLength(1);
  });

  it('counts new attempts per month but lets learners resume an open one', async () => {
    await start({ QUOTA_MAX_ATTEMPTS_PER_MONTH: 1 });
    const course = (await upload()).json();

    expect((await startAttempt(course.id, 'ada')).statusCode).toBe(201);
    const resumed = await startAttempt(course.id, 'ada');
    expect(resumed.statusCode).toBe(200);
    expect(resumed.json().resumed).toBe(true);

    const restart = await startAttempt(course.id, 'ada', { restart: true });
    expect(restart.statusCode).toBe(403);
    expect(restart.json().details).toMatchObject({ resource: 'attemptsPerMonth', limit: 1, used: 1 });
    expect(db.tables.attempts).toHaveLength(1);
  });

  it('refuses a learner the tenant has never seen once the learner quota is full', async () => {
    await start({ QUOTA_MAX_LEARNERS: 1 });
    const course = (await upload()).json();
    expect((await startAttempt(course.id, 'ada')).statusCode).toBe(201);
    expect((await startAttempt(course.id, 'ada', { restart: true })).statusCode).toBe(201);

    const res = await startAttempt(course.id, 'grace');
    expect(res.statusCode).toBe(403);
    expect(res.json().details).toMatchObject({ resource: 'learners', limit: 1, used: 1 });
    expect(db.tables.learners.map((l) => l.externalId)).toEqual(['ada']);
  });

  it('reports usage against each limit on GET /usage, with null for unlimited resources', async () => {
    await start({ QUOTA_MAX_COURSES: 10, QUOTA_MAX_STORAGE_MB: 5 });
    const course = (await upload()).json();
    await startAttempt(course.id, 'ada');

    const res = await app.inject({ method: 'GET', url: '/api/v1/usage', headers: apiKey });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.quotas).toEqual({
      courses: { used: 1, limit: 10 },
      learners: { used: 1, limit: null },
      attemptsPerMonth: { used: 1, limit: null },
      storageBytes: { used: Number(db.tables.courseVersions[0]!.sizeBytes), limit: 5 * 1024 * 1024 },
    });
    expect(body.quotas.storageBytes.used).toBeGreaterThan(0);
    expect(Date.parse(body.period.start)).toBeLessThanOrEqual(Date.now());
    expect(Date.parse(body.period.end)).toBeGreaterThan(Date.now());

    const anonymous = await app.inject({ method: 'GET', url: '/api/v1/usage' });
    expect(anonymous.statusCode).toBe(401);
  });

  it('enforces nothing and still reports usage when no quota is set', async () => {
    await start();
    expect((await upload()).statusCode).toBe(201);
    expect((await upload()).statusCode).toBe(201);

    const usage = (await app.inject({ method: 'GET', url: '/api/v1/usage', headers: apiKey })).json();
    expect(usage.quotas.courses).toEqual({ used: 2, limit: null });
  });
});
