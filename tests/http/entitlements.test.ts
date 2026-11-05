/**
 * Freemium gating through the real app: granting and revoking entitlements,
 * access checks, the learner-facing outline and the 403 on launching a paid
 * lesson.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';

import { buildApp } from '../../src/http/app.js';
import type { WebhookDispatcher } from '../../src/webhooks/index.js';
import { createTestEnv } from '../helpers/test-env.js';
import { MemoryStorage } from '../helpers/memory-storage.js';
import { createMemoryDb, type MemoryDb } from '../helpers/memory-db.js';

const TENANT = 'tenant_entitlements';
const API_KEY = 'sk_test_entitlements';
const apiKey = { 'x-api-key': API_KEY };

describe('entitlements', () => {
  let app: FastifyInstance;
  let db: MemoryDb;
  let events: Array<{ type: string; data: Record<string, any> }>;
  let topicId: string;
  let freeLesson: string;
  let paidLesson: string;

  beforeEach(async () => {
    db = createMemoryDb({ tenantId: TENANT, apiKey: API_KEY });
    events = [];
    const webhooks = {
      enqueue: async ({ type, data }: { type: string; data: Record<string, any> }) => events.push({ type, data }),
      start: () => undefined,
      stop: async () => undefined,
    } as unknown as WebhookDispatcher;
    app = await buildApp({ env: createTestEnv(), prisma: db.prisma, storage: new MemoryStorage(), webhooks });
    await app.ready();
    for (const id of ['course_intro', 'course_deep']) {
      db.tables.courses.push({ id, tenantId: TENANT, title: id, scormVersion: 'SCORM_12', masteryScore: null });
    }

    const topic = await create('/topics', { title: 'Data Protection' });
    const chapter = await create(`/topics/${topic.id}/chapters`, { title: 'Basics' });
    topicId = topic.id;
    freeLesson = (await create(`/chapters/${chapter.id}/lessons`, { courseId: 'course_intro' })).id;
    paidLesson = (await create(`/chapters/${chapter.id}/lessons`, { courseId: 'course_deep' })).id;
  });

  afterEach(async () => {
    await app.close();
  });

  const send = (method: 'POST' | 'DELETE' | 'GET', url: string, payload?: object) =>
    app.inject({ method, url: `/api/v1${url}`, headers: apiKey, ...(payload ? { payload } : {}) });

  async function create(url: string, payload: object) {
    const res = await send('POST', url, payload);
    expect(res.statusCode).toBe(201);
    return res.json();
  }

  const launch = (courseId: string, lessonId: string, learnerId = 'learner-1') =>
    send('POST', `/courses/${courseId}/attempts`, { learnerId, lessonId });

  const check = (lessonId: string) => send('POST', '/entitlements/check', { learnerId: 'learner-1', lessonId });

  it('locks paid lessons until a grant, and again after it is revoked', async () => {
    expect((await launch('course_intro', freeLesson)).statusCode).toBe(201);
    const locked = await launch('course_deep', paidLesson);
    expect(locked.statusCode).toBe(403);
    expect(locked.json()).toMatchObject({ code: 'locked', details: { lessonId: paidLesson, topicId } });
    expect((await check(paidLesson)).json()).toMatchObject({
      allowed: false,
      reason: 'no_entitlement',
      accessTier: 'paid',
      entitlementId: null,
    });

    const grant = await create('/entitlements', { learnerId: 'learner-1', topicId, source: 'stripe' });
    expect(grant).toMatchObject({ learnerId: 'learner-1', topicId, status: 'active', source: 'stripe', expiresAt: null });
    expect((await launch('course_deep', paidLesson)).statusCode).toBe(201);
    expect((await launch('course_deep', paidLesson, 'learner-2')).statusCode).toBe(403);
    expect((await check(paidLesson)).json()).toMatchObject({
      allowed: true,
      reason: 'entitled',
      entitlementId: grant.id,
      courseId: 'course_deep',
    });
    expect((await check(freeLesson)).json()).toMatchObject({ allowed: true, reason: 'free' });

    const revoked = await send('DELETE', `/entitlements/${grant.id}`);
    expect(revoked.statusCode).toBe(200);
    expect(revoked.json()).toMatchObject({ status: 'revoked', revokedAt: expect.any(String) });
    expect((await send('DELETE', `/entitlements/${grant.id}`)).statusCode).toBe(200);
    expect((await launch('course_deep', paidLesson)).statusCode).toBe(403);

    expect(events.filter((e) => e.type.startsWith('entitlement.')).map((e) => e.type)).toEqual([
      'entitlement.granted',
      'entitlement.revoked',
    ]);
  });

  it('treats a grant past expiresAt as expired', async () => {
    const grant = await create('/entitlements', {
      learnerId: 'learner-1',
      topicId,
      source: 'coupon:TRIAL',
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    });
    expect((await launch('course_deep', paidLesson)).statusCode).toBe(201);

    db.tables.entitlements.find((e) => e.id === grant.id)!.expiresAt = new Date(Date.now() - 1000);
    expect((await launch('course_deep', paidLesson)).statusCode).toBe(403);
    const listed = await send('GET', '/entitlements?learnerId=learner-1&status=expired');
    expect(listed.json().data).toEqual([expect.objectContaining({ id: grant.id, status: 'expired' })]);
    expect((await send('GET', '/entitlements?learnerId=learner-1&status=active')).json().data).toEqual([]);
    expect((await send('GET', `/entitlements?learnerId=learner-1&topicId=${topicId}`)).json().data).toHaveLength(1);
  });

  it('stops runtime calls on a paid lesson once its grant is revoked', async () => {
    const grant = await create('/entitlements', { learnerId: 'learner-1', topicId, source: 'stripe' });
    const paid = (await launch('course_deep', paidLesson)).json().attemptId;
    const free = (await launch('course_intro', freeLesson)).json().attemptId;
    const direct = (await send('POST', '/courses/course_deep/attempts', { learnerId: 'learner-2' })).json().attemptId;
    const commit = (id: string) => send('POST', `/attempts/${id}/commit`, { values: { 'cmi.core.lesson_location': 'p2' } });
    expect((await commit(paid)).statusCode).toBe(200);

    await send('DELETE', `/entitlements/${grant.id}`);
    for (const res of [
      await commit(paid),
      await send('POST', `/attempts/${paid}/sync`, { commits: [{ seq: 1, values: {} }] }),
      await send('GET', `/attempts/${paid}/runtime`),
    ]) {
      expect(res.statusCode).toBe(403);
      expect(res.json()).toMatchObject({ code: 'locked', details: { lessonId: paidLesson, topicId } });
    }
    expect((await commit(free)).statusCode).toBe(200);
    expect((await commit(direct)).statusCode).toBe(200);
    expect((await send('GET', '/attempts/missing/runtime')).statusCode).toBe(404);

    await create('/entitlements', { learnerId: 'learner-1', topicId, source: 'stripe' });
    expect((await commit(paid)).statusCode).toBe(200);
  });

  it('gates a resumed attempt as the lesson it was resumed through, until the lesson is deleted', async () => {
    const direct = await send('POST', '/courses/course_deep/attempts', { learnerId: 'learner-1' });
    const attemptId = direct.json().attemptId;
    const grant = await create('/entitlements', {
      learnerId: 'learner-1',
      topicId,
      source: 'coupon:TRIAL',
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    });
    const resumed = await launch('course_deep', paidLesson);
    expect(resumed.json()).toMatchObject({ attemptId, resumed: true });

    db.tables.entitlements.find((e) => e.id === grant.id)!.expiresAt = new Date(Date.now() - 1000);
    expect((await send('GET', `/attempts/${attemptId}/runtime`)).statusCode).toBe(403);

    expect((await send('DELETE', `/lessons/${paidLesson}`)).statusCode).toBe(204);
    expect((await send('GET', `/attempts/${attemptId}/runtime`)).statusCode).toBe(200);
  });

  it('marks locked lessons in the learner outline', async () => {
    const anonymous = (await send('GET', `/topics/${topicId}/outline`)).json();
    expect(anonymous.entitled).toBe(false);
    expect(anonymous.chapters[0].lessons.map((l: any) => [l.accessTier, l.locked])).toEqual([
      ['free', false],
      ['paid', true],
    ]);

    await create('/entitlements', { learnerId: 'learner-1', topicId, source: 'admin' });
    const entitled = (await send('GET', `/topics/${topicId}/outline?learnerId=learner-1`)).json();
    expect(entitled.entitled).toBe(true);
    expect(entitled.chapters[0].lessons.map((l: any) => l.locked)).toEqual([false, false]);
    expect((await send('GET', '/topics/missing/outline')).statusCode).toBe(404);
  });

  it('launches a course without a lessonId as before, and rejects a lesson of another course', async () => {
    expect((await send('POST', '/courses/course_deep/attempts', { learnerId: 'learner-1' })).statusCode).toBe(201);
    const mismatch = await launch('course_intro', paidLesson);
    expect(mismatch.statusCode).toBe(400);
    expect(mismatch.json().code).toBe('invalid_request');
    expect((await launch('course_intro', 'missing')).json()).toMatchObject({ code: 'lesson_not_found' });
    const notString = await send('POST', '/courses/course_deep/attempts', { learnerId: 'learner-1', lessonId: {} });
    expect(notString.statusCode).toBe(400);
  });

  it('validates grants', async () => {
    const bad = [
      { topicId, source: 'admin' },
      { learnerId: 'learner-1', source: 'admin' },
      { learnerId: 'learner-1', topicId },
      { learnerId: 'learner-1', topicId, source: 'admin', expiresAt: '2001-01-01T00:00:00Z' },
      { learnerId: 'learner-1', topicId, source: 'admin', expiresAt: 'soon' },
    ];
    for (const payload of bad) {
      const res = await send('POST', '/entitlements', payload);
      expect(res.statusCode, JSON.stringify(payload)).toBe(400);
    }
    const missing = await send('POST', '/entitlements', { learnerId: 'learner-1', topicId: 'missing', source: 'admin' });
    expect(missing.json()).toMatchObject({ code: 'topic_not_found' });
    expect((await send('GET', '/entitlements?learnerId=learner-1&status=gone')).statusCode).toBe(400);
    expect((await send('GET', '/entitlements')).statusCode).toBe(400);
    expect((await send('DELETE', '/entitlements/missing')).statusCode).toBe(404);
    expect((await app.inject({ method: 'GET', url: '/api/v1/entitlements?learnerId=learner-1' })).statusCode).toBe(401);
  });

  it('drops a topic\'s entitlements with the topic', async () => {
    await create('/entitlements', { learnerId: 'learner-1', topicId, source: 'admin' });
    expect((await send('DELETE', `/topics/${topicId}`)).statusCode).toBe(204);
    expect((await send('GET', '/entitlements?learnerId=learner-1')).json().data).toEqual([]);
  });
});
