/**
 * Topic → Chapter → Lesson authoring through the real app: tree reads, demo
 * access tiers, re-sequencing, moves between chapters, cascades and the
 * course-in-use guard.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';

import { buildApp } from '../../src/http/app.js';
import { createTestEnv } from '../helpers/test-env.js';
import { MemoryStorage } from '../helpers/memory-storage.js';
import { createMemoryDb, type MemoryDb } from '../helpers/memory-db.js';
import { buildScormZip } from '../helpers/scorm-fixture.js';

const TENANT = 'tenant_topics';
const API_KEY = 'sk_test_topics';
const apiKey = { 'x-api-key': API_KEY };

function multipart(zip: Buffer) {
  const boundary = '----topics-boundary';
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

describe('course hierarchy', () => {
  let app: FastifyInstance;
  let db: MemoryDb;
  let courseId: string;

  beforeEach(async () => {
    db = createMemoryDb({ tenantId: TENANT, apiKey: API_KEY });
    app = await buildApp({ env: createTestEnv(), prisma: db.prisma, storage: new MemoryStorage() });
    await app.ready();
    const uploaded = await app.inject({
      method: 'POST',
      url: '/api/v1/courses',
      ...multipart(buildScormZip({ title: 'Fire Extinguishers' })),
    });
    expect(uploaded.statusCode).toBe(201);
    courseId = uploaded.json().id;
  });

  afterEach(async () => {
    await app.close();
  });

  const send = (method: 'POST' | 'PATCH' | 'DELETE' | 'GET', url: string, payload?: object) =>
    app.inject({ method, url: `/api/v1${url}`, headers: apiKey, ...(payload ? { payload } : {}) });

  async function create(url: string, payload: object) {
    const res = await send('POST', url, payload);
    expect(res.statusCode).toBe(201);
    return res.json();
  }

  async function tree(topicId: string) {
    const res = await send('GET', `/topics/${topicId}`);
    expect(res.statusCode).toBe(200);
    return res.json();
  }

  it('builds a topic tree with the demo access rule applied by default', async () => {
    const topic = await create('/topics', { title: 'Workplace Safety 101', description: 'Annual refresher' });
    expect(topic).toMatchObject({ slug: 'workplace-safety-101', title: 'Workplace Safety 101', chapters: [] });

    const intro = await create(`/topics/${topic.id}/chapters`, { title: 'Introduction' });
    const fire = await create(`/topics/${topic.id}/chapters`, { title: 'Fire' });
    const first = await create(`/chapters/${intro.id}/lessons`, { courseId });
    const second = await create(`/chapters/${intro.id}/lessons`, { courseId, title: 'Exits', estimatedMinutes: 15 });
    const teaser = await create(`/chapters/${fire.id}/lessons`, { courseId, accessTier: 'free' });
    const locked = await create(`/chapters/${fire.id}/lessons`, { courseId });

    expect(first).toMatchObject({ title: 'Fire Extinguishers', position: 0, accessTier: 'free', estimatedMinutes: null });
    expect(second).toMatchObject({ title: 'Exits', position: 1, accessTier: 'paid', estimatedMinutes: 15 });
    expect(teaser.accessTier).toBe('free');
    expect(locked.accessTier).toBe('paid');

    const full = await tree(topic.id);
    expect(full.chapters.map((c: any) => [c.title, c.position])).toEqual([['Introduction', 0], ['Fire', 1]]);
    expect(full.chapters[0].lessons.map((l: any) => l.id)).toEqual([first.id, second.id]);

    const list = await send('GET', '/topics');
    expect(list.json().data).toEqual([expect.objectContaining({ id: topic.id, slug: 'workplace-safety-101' })]);
    expect(list.json().data[0].chapters).toBeUndefined();
  });

  it('re-sequences chapters and lessons and closes gaps on delete', async () => {
    const topic = await create('/topics', { title: 'Safety' });
    const [a, b, c] = [
      await create(`/topics/${topic.id}/chapters`, { title: 'A' }),
      await create(`/topics/${topic.id}/chapters`, { title: 'B' }),
      await create(`/topics/${topic.id}/chapters`, { title: 'C' }),
    ];

    const moved = await send('PATCH', `/chapters/${c.id}`, { position: 0 });
    expect(moved.json()).toMatchObject({ id: c.id, position: 0 });
    expect((await tree(topic.id)).chapters.map((ch: any) => ch.title)).toEqual(['C', 'A', 'B']);

    // Inserting at a position past the end appends.
    const d = await create(`/topics/${topic.id}/chapters`, { title: 'D', position: 99 });
    expect(d.position).toBe(3);
    const e = await create(`/topics/${topic.id}/chapters`, { title: 'E', position: 1 });
    expect(e.position).toBe(1);
    expect((await tree(topic.id)).chapters.map((ch: any) => ch.title)).toEqual(['C', 'E', 'A', 'B', 'D']);

    expect((await send('DELETE', `/chapters/${a.id}`)).statusCode).toBe(204);
    const after = await tree(topic.id);
    expect(after.chapters.map((ch: any) => [ch.title, ch.position])).toEqual([
      ['C', 0],
      ['E', 1],
      ['B', 2],
      ['D', 3],
    ]);
    expect(b.id).toBe(after.chapters[2].id);
  });

  it('moves a lesson to another chapter and renumbers both', async () => {
    const topic = await create('/topics', { title: 'Safety' });
    const one = await create(`/topics/${topic.id}/chapters`, { title: 'One' });
    const two = await create(`/topics/${topic.id}/chapters`, { title: 'Two' });
    const l1 = await create(`/chapters/${one.id}/lessons`, { courseId, title: 'L1' });
    const l2 = await create(`/chapters/${one.id}/lessons`, { courseId, title: 'L2' });
    const l3 = await create(`/chapters/${two.id}/lessons`, { courseId, title: 'L3' });

    const res = await send('PATCH', `/lessons/${l1.id}`, { chapterId: two.id, position: 0, accessTier: 'paid' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ chapterId: two.id, position: 0, accessTier: 'paid' });

    const full = await tree(topic.id);
    expect(full.chapters[0].lessons.map((l: any) => [l.id, l.position])).toEqual([[l2.id, 0]]);
    expect(full.chapters[1].lessons.map((l: any) => [l.id, l.position])).toEqual([
      [l1.id, 0],
      [l3.id, 1],
    ]);

    expect((await send('DELETE', `/lessons/${l1.id}`)).statusCode).toBe(204);
    expect((await tree(topic.id)).chapters[1].lessons.map((l: any) => [l.id, l.position])).toEqual([[l3.id, 0]]);
  });

  it('enforces unique slugs per tenant and validates input', async () => {
    const topic = await create('/topics', { title: 'Safety', slug: 'safety' });
    const other = await create('/topics', { title: 'Safety 2' });

    const taken = await send('POST', '/topics', { title: 'Again', slug: 'safety' });
    expect(taken.statusCode).toBe(409);
    expect(taken.json().code).toBe('topic_slug_taken');
    expect((await send('PATCH', `/topics/${other.id}`, { slug: 'safety' })).json().code).toBe('topic_slug_taken');
    // Keeping its own slug is not a conflict.
    expect((await send('PATCH', `/topics/${topic.id}`, { slug: 'safety', title: 'Renamed' })).json().title).toBe(
      'Renamed',
    );

    const chapter = await create(`/topics/${topic.id}/chapters`, { title: 'One' });
    const invalid: Array<[string, string, object]> = [
      ['POST', '/topics', { title: '   ' }],
      ['POST', '/topics', { title: '!!!' }],
      ['POST', '/topics', { title: 'Ok', slug: 'Not A Slug' }],
      ['POST', '/topics', { title: 'Ok', coverImageUrl: 'javascript:alert(1)' }],
      ['POST', `/topics/${topic.id}/chapters`, { title: 'Two', position: -1 }],
      ['POST', `/chapters/${chapter.id}/lessons`, {}],
      ['POST', `/chapters/${chapter.id}/lessons`, { courseId, accessTier: 'premium' }],
      ['POST', `/chapters/${chapter.id}/lessons`, { courseId, estimatedMinutes: 1.5 }],
    ];
    for (const [method, url, payload] of invalid) {
      const res = await send(method as 'POST', url, payload);
      expect(res.statusCode, `${url} ${JSON.stringify(payload)}`).toBe(400);
      expect(res.json().code).toBe('invalid_request');
    }

    const missing = await send('POST', `/chapters/${chapter.id}/lessons`, { courseId: 'nope' });
    expect(missing.statusCode).toBe(404);
    expect(missing.json().code).toBe('course_not_found');
    expect((await send('GET', '/topics/nope')).json().code).toBe('topic_not_found');
    expect((await send('PATCH', '/chapters/nope', { title: 'x' })).json().code).toBe('chapter_not_found');
    expect((await send('DELETE', '/lessons/nope')).json().code).toBe('lesson_not_found');
  });

  it('keeps topics tenant-scoped and requires an API key', async () => {
    const topic = await create('/topics', { title: 'Safety' });
    db.tables.topics[0]!.tenantId = 'someone_else';
    expect((await send('GET', `/topics/${topic.id}`)).statusCode).toBe(404);
    expect((await send('GET', '/topics')).json().data).toEqual([]);

    const anonymous = await app.inject({ method: 'GET', url: '/api/v1/topics' });
    expect(anonymous.statusCode).toBe(401);
  });

  it('refuses to delete a course a lesson still uses, and deleting the topic frees it', async () => {
    const topic = await create('/topics', { title: 'Safety' });
    const chapter = await create(`/topics/${topic.id}/chapters`, { title: 'One' });
    await create(`/chapters/${chapter.id}/lessons`, { courseId });

    const blocked = await send('DELETE', `/courses/${courseId}`);
    expect(blocked.statusCode).toBe(409);
    expect(blocked.json().code).toBe('course_in_use');

    expect((await send('DELETE', `/topics/${topic.id}`)).statusCode).toBe(204);
    expect(db.tables.chapters).toHaveLength(0);
    expect(db.tables.lessons).toHaveLength(0);
    expect((await send('DELETE', `/courses/${courseId}`)).statusCode).toBe(204);
  });
});
