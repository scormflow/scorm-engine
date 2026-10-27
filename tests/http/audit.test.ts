/**
 * The compliance audit log through the real app: which requests are recorded,
 * what an entry carries, filtering, paging, CSV export and tenant isolation.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';

import { buildApp } from '../../src/http/app.js';
import type { WebhookDispatcher } from '../../src/webhooks/index.js';
import { createTestEnv } from '../helpers/test-env.js';
import { MemoryStorage } from '../helpers/memory-storage.js';
import { createMemoryDb, type MemoryDb } from '../helpers/memory-db.js';
import { buildScormZip } from '../helpers/scorm-fixture.js';

const TENANT = 'tenant_audit';
const API_KEY = 'sk_test_audit';
const apiKey = { 'x-api-key': API_KEY };
const BASE = '/api/v1/audit-log';

function multipart(zip: Buffer, headers: Record<string, string> = {}) {
  const boundary = '----audit-boundary';
  return {
    payload: Buffer.concat([
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="course.zip"\r\n` +
          'Content-Type: application/zip\r\n\r\n',
      ),
      zip,
      Buffer.from(`\r\n--${boundary}--\r\n`),
    ]),
    headers: { ...apiKey, ...headers, 'content-type': `multipart/form-data; boundary=${boundary}` },
  };
}

describe('audit log', () => {
  let app: FastifyInstance;
  let db: MemoryDb;

  beforeEach(async () => {
    db = createMemoryDb({ tenantId: TENANT, apiKey: API_KEY });
    const webhooks = {
      enqueue: async () => undefined,
      start: () => undefined,
      stop: async () => undefined,
    } as unknown as WebhookDispatcher;
    app = await buildApp({ env: createTestEnv(), prisma: db.prisma, storage: new MemoryStorage(), webhooks });
    await app.ready();
  });

  afterEach(async () => {
    await app.close();
  });

  // Entries are written from the onResponse hook, after inject has resolved.
  const settle = () => new Promise((resolve) => setImmediate(resolve));

  async function upload(headers: Record<string, string> = {}) {
    const res = await app.inject({ method: 'POST', url: '/api/v1/courses', ...multipart(buildScormZip(), headers) });
    expect(res.statusCode, res.body).toBe(201);
    return res.json();
  }

  async function list(query = '') {
    await settle();
    const res = await app.inject({ method: 'GET', url: `${BASE}${query}`, headers: apiKey });
    expect(res.statusCode, res.body).toBe(200);
    return res.json();
  }

  it('records course upload and deletion with the key, actor, resource and outcome', async () => {
    const course = await upload({ 'x-audit-actor': '  admin@example.com ' });
    const del = await app.inject({ method: 'DELETE', url: `/api/v1/courses/${course.id}?force=1`, headers: apiKey });
    expect(del.statusCode).toBe(204);

    const { data, pagination } = await list();
    expect(pagination).toEqual({ nextCursor: null, hasMore: false });
    expect(data.map((e: any) => e.action)).toEqual(['course.delete', 'course.create']);
    const [deleted, created] = data;
    expect(created).toMatchObject({
      outcome: 'success',
      statusCode: 201,
      resourceId: course.id,
      apiKeyId: 'apikey_e2e',
      actor: 'admin@example.com',
      method: 'POST',
      path: '/api/v1/courses',
    });
    expect(created.requestId).toEqual(expect.any(String));
    expect(deleted).toMatchObject({
      resourceId: course.id,
      actor: null,
      method: 'DELETE',
      path: `/api/v1/courses/${course.id}`,
    });
    expect(db.tables.auditLogEntries.every((e) => e.tenantId === TENANT)).toBe(true);
  });

  it('does not record reads, validation or requests without a valid key', async () => {
    await app.inject({ method: 'GET', url: '/api/v1/courses', headers: apiKey });
    await app.inject({ method: 'POST', url: '/api/v1/courses/validate', ...multipart(buildScormZip()) });
    await app.inject({ method: 'DELETE', url: '/api/v1/courses/whatever' });
    await app.inject({ method: 'DELETE', url: '/api/v1/courses/whatever', headers: { 'x-api-key': 'sk_wrong' } });

    expect((await list()).data).toEqual([]);
  });

  it('records refused requests as failures', async () => {
    const res = await app.inject({ method: 'DELETE', url: '/api/v1/courses/course_missing', headers: apiKey });
    expect(res.statusCode).toBe(404);

    const { data } = await list();
    expect(data).toHaveLength(1);
    expect(data[0]).toMatchObject({
      action: 'course.delete',
      outcome: 'failure',
      statusCode: 404,
      resourceId: 'course_missing',
    });
  });

  it('records releases and rollbacks against the course', async () => {
    const course = await upload();
    const published = await app.inject({
      method: 'POST',
      url: `/api/v1/courses/${course.id}/versions`,
      ...multipart(buildScormZip({ title: 'Second release' })),
    });
    expect(published.statusCode, published.body).toBe(201);
    const rollback = await app.inject({
      method: 'POST',
      url: `/api/v1/courses/${course.id}/rollback`,
      headers: apiKey,
      payload: { version: 1 },
    });
    expect(rollback.statusCode, rollback.body).toBe(200);

    const { data } = await list(`?resourceId=${course.id}`);
    expect(data.map((e: any) => e.action)).toEqual(['course.rollback', 'course.version.publish', 'course.create']);
    expect(data.every((e: any) => e.resourceId === course.id)).toBe(true);
    expect((await list('?action=course.rollback')).data).toHaveLength(1);
  });

  it('keeps answering when the audit write fails', async () => {
    db.prisma.auditLogEntry.create = (async () => {
      throw new Error('database unavailable');
    }) as any;

    await upload();
    expect((await list()).data).toEqual([]);
  });

  it('truncates long actor names', async () => {
    await upload({ 'x-audit-actor': 'a'.repeat(500) });
    const [entry] = (await list()).data;
    expect(entry.actor).toHaveLength(200);
  });

  describe('listing', () => {
    function seed(rows: Array<Record<string, unknown>>) {
      for (const row of rows) {
        db.tables.auditLogEntries.push({
          id: `aud_${db.tables.auditLogEntries.length + 1}`,
          tenantId: TENANT,
          apiKeyId: 'apikey_e2e',
          actor: null,
          action: 'course.create',
          resourceId: null,
          method: 'POST',
          path: '/api/v1/courses',
          statusCode: 201,
          ip: '127.0.0.1',
          requestId: null,
          ...row,
        });
      }
    }

    beforeEach(() => {
      seed([
        { createdAt: new Date('2026-10-01T09:00:00Z'), actor: 'ana', resourceId: 'course_1' },
        { createdAt: new Date('2026-10-02T09:00:00Z'), action: 'course.delete', statusCode: 404, actor: 'ben' },
        { createdAt: new Date('2026-10-03T09:00:00Z'), action: 'webhook.secret.rotate', apiKeyId: 'apikey_ci' },
        { createdAt: new Date('2026-10-04T09:00:00Z'), tenantId: 'tenant_other', actor: 'ana' },
      ]);
    });

    it('returns only the caller tenant, newest first, and pages with before', async () => {
      const first = await list('?limit=2');
      expect(first.data.map((e: any) => e.id)).toEqual(['aud_3', 'aud_2']);
      expect(first.pagination).toEqual({ nextCursor: '2026-10-02T09:00:00.000Z', hasMore: true });

      const second = await list(`?limit=2&before=${first.pagination.nextCursor}`);
      expect(second.data.map((e: any) => e.id)).toEqual(['aud_1']);
      expect(second.pagination.hasMore).toBe(false);
    });

    it('filters by actor, key, outcome and time range', async () => {
      expect((await list('?actor=ana')).data.map((e: any) => e.id)).toEqual(['aud_1']);
      expect((await list('?apiKeyId=apikey_ci')).data.map((e: any) => e.id)).toEqual(['aud_3']);
      expect((await list('?outcome=failure')).data.map((e: any) => e.id)).toEqual(['aud_2']);
      expect((await list('?outcome=success')).data.map((e: any) => e.id)).toEqual(['aud_3', 'aud_1']);
      expect(
        (await list('?since=2026-10-02T00:00:00Z&before=2026-10-03T00:00:00Z')).data.map((e: any) => e.id),
      ).toEqual(['aud_2']);
    });

    it('rejects unknown actions, outcomes, timestamps and formats', async () => {
      for (const query of ['?action=course.explode', '?outcome=maybe', '?since=yesterday', '?format=xml']) {
        const res = await app.inject({ method: 'GET', url: `${BASE}${query}`, headers: apiKey });
        expect(res.statusCode, query).toBe(400);
        expect(res.json().code).toBe('invalid_request');
      }
    });

    it('exports CSV', async () => {
      seed([{ createdAt: new Date('2026-10-05T09:00:00Z'), actor: '=HYPERLINK("x")' }]);
      const res = await app.inject({ method: 'GET', url: `${BASE}?format=csv&limit=2`, headers: apiKey });
      expect(res.statusCode).toBe(200);
      expect(res.headers['content-type']).toContain('text/csv');
      expect(res.headers['x-next-cursor']).toBe('2026-10-03T09:00:00.000Z');
      const lines = res.body.trim().split('\n');
      expect(lines[0]).toBe('id,createdAt,action,outcome,statusCode,resourceId,apiKeyId,actor,method,path,ip,requestId');
      expect(lines[1]).toContain(`"'=HYPERLINK(""x"")"`);
      expect(lines).toHaveLength(3);
    });

    it('needs an API key', async () => {
      const res = await app.inject({ method: 'GET', url: BASE });
      expect(res.statusCode).toBe(401);
    });
  });

  it('lists the recorded actions', async () => {
    const res = await app.inject({ method: 'GET', url: `${BASE}/actions`, headers: apiKey });
    expect(res.statusCode).toBe(200);
    expect(res.json().data).toContain('certificate.revoke');
  });
});
