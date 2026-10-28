import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';

import { buildApp } from '../../src/http/app.js';
import { MAX_STATEMENT_LENGTH } from '../../src/attestations/index.js';
import type { WebhookDispatcher } from '../../src/webhooks/index.js';
import { createTestEnv } from '../helpers/test-env.js';
import { MemoryStorage } from '../helpers/memory-storage.js';
import { createMemoryDb, type MemoryDb } from '../helpers/memory-db.js';

const TENANT = 'tenant_attest';
const API_KEY = 'sk_test_attestations';
const apiKey = { 'x-api-key': API_KEY };
const STATEMENT = 'I have read and understood the Code of Conduct.';

describe('attestations', () => {
  let app: FastifyInstance;
  let db: MemoryDb;
  let events: Array<{ type: string; data: Record<string, any> }>;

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
    db.tables.courses.push(
      { id: 'course_2004', tenantId: TENANT, title: 'Code of Conduct', scormVersion: 'SCORM_2004_4', masteryScore: null },
      { id: 'course_12', tenantId: TENANT, title: 'Data Privacy', scormVersion: 'SCORM_12', masteryScore: null },
    );
  });

  afterEach(async () => app.close());

  async function newAttempt(learnerId = 'learner-1', courseId = 'course_2004') {
    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/courses/${courseId}/attempts`,
      payload: { learnerId },
      headers: apiKey,
    });
    expect(res.statusCode).toBe(201);
    return res.json().attemptId as string;
  }

  const commit = (attemptId: string, values: Record<string, string>) =>
    app.inject({
      method: 'POST',
      url: `/api/v1/attempts/${attemptId}/commit`,
      payload: { values, terminate: true },
      headers: apiKey,
    });

  async function tokenFor(attemptId: string) {
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/attempt-token',
      payload: { attemptId },
      headers: apiKey,
    });
    return { authorization: `Bearer ${res.json().token}` };
  }

  const attest = (attemptId: string, payload: Record<string, unknown>, headers: Record<string, string> = apiKey) =>
    app.inject({ method: 'POST', url: `/api/v1/attempts/${attemptId}/attestation`, payload, headers });

  const recorded = () => events.filter((e) => e.type === 'attestation.recorded');

  it('lets the learner sign a completed attempt once, with their attempt token', async () => {
    const attemptId = await newAttempt();
    await commit(attemptId, { 'cmi.completion_status': 'completed', 'cmi.success_status': 'passed' });
    const learner = { ...(await tokenFor(attemptId)), 'user-agent': 'Mozilla/5.0 (test)' };

    const missing = await app.inject({ method: 'GET', url: `/api/v1/attempts/${attemptId}/attestation`, headers: learner });
    expect(missing.statusCode).toBe(404);
    expect(missing.json().code).toBe('attestation_not_found');

    const signed = await attest(attemptId, { statement: `  ${STATEMENT}\n`, signature: ' Grace Hopper ' }, learner);
    expect(signed.statusCode).toBe(201);
    expect(signed.json()).toMatchObject({
      status: 'valid',
      attemptId,
      courseId: 'course_2004',
      courseVersionId: null,
      learnerId: 'learner-1',
      statement: STATEMENT,
      signature: 'Grace Hopper',
      ip: '127.0.0.1',
      userAgent: 'Mozilla/5.0 (test)',
      revokedAt: null,
    });
    expect(recorded()).toHaveLength(1);
    expect(recorded()[0]!.data).toMatchObject({ attestationId: signed.json().id, attemptId, learnerId: 'learner-1' });

    // A second submission doesn't replace what was signed.
    const again = await attest(attemptId, { statement: 'Something else', signature: 'G. Hopper' }, learner);
    expect(again.statusCode).toBe(200);
    expect(again.json()).toMatchObject({ id: signed.json().id, statement: STATEMENT, signature: 'Grace Hopper' });
    expect(db.tables.attestations).toHaveLength(1);
    expect(recorded()).toHaveLength(1);

    const own = await app.inject({ method: 'GET', url: `/api/v1/attempts/${attemptId}/attestation`, headers: learner });
    expect(own.json().id).toBe(signed.json().id);
  });

  it('accepts SCORM 1.2 passed and completed, but not failed or unfinished attempts', async () => {
    const passed12 = await newAttempt('learner-1', 'course_12');
    await commit(passed12, { 'cmi.core.lesson_status': 'passed' });
    expect((await attest(passed12, { statement: STATEMENT, signature: 'A' })).statusCode).toBe(201);

    const completed12 = await newAttempt('learner-2', 'course_12');
    await commit(completed12, { 'cmi.core.lesson_status': 'completed' });
    expect((await attest(completed12, { statement: STATEMENT, signature: 'B' })).statusCode).toBe(201);

    const failed12 = await newAttempt('learner-3', 'course_12');
    await commit(failed12, { 'cmi.core.lesson_status': 'failed' });
    const failed2004 = await newAttempt('learner-4');
    await commit(failed2004, { 'cmi.completion_status': 'completed', 'cmi.success_status': 'failed' });
    const unfinished = await newAttempt('learner-5');
    await commit(unfinished, { 'cmi.completion_status': 'incomplete' });
    for (const attemptId of [failed12, failed2004, unfinished]) {
      const res = await attest(attemptId, { statement: STATEMENT, signature: 'C' });
      expect(res.statusCode).toBe(409);
      expect(res.json().code).toBe('attempt_not_eligible');
    }
    expect(db.tables.attestations).toHaveLength(2);
  });

  it('pins the course version the learner took', async () => {
    const attemptId = await newAttempt();
    await commit(attemptId, { 'cmi.completion_status': 'completed' });
    db.tables.attempts.find((a) => a.id === attemptId)!.courseVersionId = 'version_3';

    const res = await attest(attemptId, { statement: STATEMENT, signature: 'Grace Hopper' });
    expect(res.json().courseVersionId).toBe('version_3');
  });

  it('rejects a missing, blank or oversized statement or signature', async () => {
    const attemptId = await newAttempt();
    await commit(attemptId, { 'cmi.completion_status': 'completed' });

    for (const payload of [
      { signature: 'Grace Hopper' },
      { statement: '   ', signature: 'Grace Hopper' },
      { statement: 'x'.repeat(MAX_STATEMENT_LENGTH + 1), signature: 'Grace Hopper' },
      { statement: STATEMENT },
      { statement: STATEMENT, signature: 42 },
      { statement: STATEMENT, signature: 'x'.repeat(201) },
    ]) {
      const res = await attest(attemptId, payload);
      expect(res.statusCode).toBe(400);
      expect(res.json().code).toBe('invalid_request');
    }
    expect(db.tables.attestations).toHaveLength(0);

    const unknown = await attest('nope', { statement: STATEMENT, signature: 'Grace Hopper' });
    expect(unknown.statusCode).toBe(404);
    expect(unknown.json().code).toBe('attempt_not_found');
  });

  it('lists, filters, pages, reads and revokes, auditing the revocation', async () => {
    const a1 = await newAttempt('learner-1');
    await commit(a1, { 'cmi.completion_status': 'completed' });
    const a2 = await newAttempt('learner-2', 'course_12');
    await commit(a2, { 'cmi.core.lesson_status': 'passed' });
    await attest(a1, { statement: STATEMENT, signature: 'One' });
    await attest(a2, { statement: STATEMENT, signature: 'Two' });
    db.tables.attestations[0]!.attestedAt = new Date('2026-10-10T00:00:00Z');
    db.tables.attestations[1]!.attestedAt = new Date('2026-10-11T00:00:00Z');

    const first = await app.inject({ method: 'GET', url: '/api/v1/attestations?limit=1', headers: apiKey });
    expect(first.json().data.map((a: any) => a.attemptId)).toEqual([a2]);
    expect(first.json().pagination).toEqual({ nextCursor: '2026-10-11T00:00:00.000Z', hasMore: true });
    const next = await app.inject({
      method: 'GET',
      url: `/api/v1/attestations?limit=1&before=${first.json().pagination.nextCursor}`,
      headers: apiKey,
    });
    expect(next.json()).toMatchObject({ data: [{ attemptId: a1 }], pagination: { nextCursor: null, hasMore: false } });

    const byCourse = await app.inject({ method: 'GET', url: '/api/v1/attestations?courseId=course_12', headers: apiKey });
    expect(byCourse.json().data.map((a: any) => a.attemptId)).toEqual([a2]);
    const mine = await app.inject({ method: 'GET', url: '/api/v1/attestations?learnerId=learner-1', headers: apiKey });
    expect(mine.json().data.map((a: any) => a.attemptId)).toEqual([a1]);
    const nobody = await app.inject({ method: 'GET', url: '/api/v1/attestations?learnerId=ghost', headers: apiKey });
    expect(nobody.json().data).toEqual([]);
    for (const query of ['status=lost', 'before=yesterday']) {
      const bad = await app.inject({ method: 'GET', url: `/api/v1/attestations?${query}`, headers: apiKey });
      expect(bad.statusCode).toBe(400);
    }

    const id = mine.json().data[0].id as string;
    const one = await app.inject({ method: 'GET', url: `/api/v1/attestations/${id}`, headers: apiKey });
    expect(one.json()).toMatchObject({ id, status: 'valid', signature: 'One' });
    const ghost = await app.inject({ method: 'GET', url: '/api/v1/attestations/ghost', headers: apiKey });
    expect(ghost.statusCode).toBe(404);

    const tooLong = await app.inject({
      method: 'POST',
      url: `/api/v1/attestations/${id}/revoke`,
      payload: { reason: 'x'.repeat(501) },
      headers: apiKey,
    });
    expect(tooLong.statusCode).toBe(400);
    const revoked = await app.inject({
      method: 'POST',
      url: `/api/v1/attestations/${id}/revoke`,
      payload: { reason: 'Signed by a manager on their behalf' },
      headers: { ...apiKey, 'x-audit-actor': 'compliance@example.com' },
    });
    expect(revoked.json()).toMatchObject({ status: 'revoked', revokedReason: 'Signed by a manager on their behalf' });
    // Revoking again keeps the original revocation and doesn't re-announce it.
    await app.inject({ method: 'POST', url: `/api/v1/attestations/${id}/revoke`, headers: apiKey });
    expect(events.filter((e) => e.type === 'attestation.revoked')).toHaveLength(1);

    const valid = await app.inject({ method: 'GET', url: '/api/v1/attestations?status=valid', headers: apiKey });
    expect(valid.json().data.map((a: any) => a.attemptId)).toEqual([a2]);
    const gone = await app.inject({ method: 'GET', url: '/api/v1/attestations?status=revoked', headers: apiKey });
    expect(gone.json().data.map((a: any) => a.id)).toEqual([id]);

    await new Promise((resolve) => setImmediate(resolve));
    const audited = db.tables.auditLogEntries.filter((e) => e.action === 'attestation.revoke');
    expect(audited).toHaveLength(3);
    expect(audited[1]).toMatchObject({ resourceId: id, actor: 'compliance@example.com', statusCode: 200 });
  });

  it('guards access', async () => {
    const attemptId = await newAttempt();
    await commit(attemptId, { 'cmi.completion_status': 'completed' });
    const other = await newAttempt('learner-9');
    await commit(other, { 'cmi.completion_status': 'completed' });
    const learner = await tokenFor(attemptId);

    expect((await attest(attemptId, { statement: STATEMENT, signature: 'A' }, {})).statusCode).toBe(401);
    // An attempt token signs for its own attempt only.
    expect((await attest(other, { statement: STATEMENT, signature: 'A' }, learner)).statusCode).toBe(403);
    const signed = await attest(attemptId, { statement: STATEMENT, signature: 'A' }, learner);
    expect(signed.statusCode).toBe(201);

    // Reviewing and revoking need the API key.
    expect((await app.inject({ method: 'GET', url: '/api/v1/attestations', headers: learner })).statusCode).toBe(401);
    const revoke = await app.inject({
      method: 'POST',
      url: `/api/v1/attestations/${signed.json().id}/revoke`,
      headers: learner,
    });
    expect(revoke.statusCode).toBe(401);
  });
});
