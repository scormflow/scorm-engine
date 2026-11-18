/**
 * SCORM dispatch through the real app: creating and governing dispatches,
 * the downloaded wrapper package, launches from an external LMS and cutting
 * those launches off again.
 */
import AdmZip from 'adm-zip';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';

import { buildApp } from '../../src/http/app.js';
import { validateScormPackage } from '../../src/validator/index.js';
import type { WebhookDispatcher } from '../../src/webhooks/index.js';
import { createTestEnv } from '../helpers/test-env.js';
import { MemoryStorage } from '../helpers/memory-storage.js';
import { createMemoryDb, type MemoryDb } from '../helpers/memory-db.js';

const TENANT = 'tenant_dispatch';
const API_KEY = 'sk_test_dispatch';
const apiKey = { 'x-api-key': API_KEY };
const PORTAL = { origin: 'https://acme.lms.example' };

describe('dispatches', () => {
  let app: FastifyInstance;
  let db: MemoryDb;
  let storage: MemoryStorage;
  let events: Array<{ type: string; data: Record<string, any> }>;
  let topicId: string;
  let lesson12: string;
  let lesson2004: string;

  beforeEach(async () => {
    db = createMemoryDb({ tenantId: TENANT, apiKey: API_KEY });
    events = [];
    const webhooks = {
      enqueue: async ({ type, data }: { type: string; data: Record<string, any> }) => events.push({ type, data }),
      start: () => undefined,
      stop: async () => undefined,
    } as unknown as WebhookDispatcher;
    storage = new MemoryStorage();
    app = await buildApp({ env: createTestEnv(), prisma: db.prisma, storage, webhooks });
    await app.ready();
    for (const [id, scormVersion] of [
      ['course_12', 'SCORM_12'],
      ['course_12b', 'SCORM_12'],
      ['course_2004', 'SCORM_2004_4'],
    ]) {
      db.tables.courses.push({
        id,
        tenantId: TENANT,
        title: id,
        scormVersion,
        masteryScore: null,
        launchUrl: `courses/${id}/index.html`,
        storageKey: `courses/${id}`,
      });
    }

    const topic = await create('/topics', { title: 'Safety' });
    topicId = topic.id;
    const chapter = await create(`/topics/${topic.id}/chapters`, { title: 'Basics' });
    lesson12 = (await create(`/chapters/${chapter.id}/lessons`, { courseId: 'course_12', title: 'Fire & Exits' })).id;
    lesson2004 = (await create(`/chapters/${chapter.id}/lessons`, { courseId: 'course_2004', accessTier: 'paid' })).id;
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

  const launch = (
    dispatch: { id: string; key: string },
    learnerId = 'u-1',
    headers: Record<string, string> = PORTAL,
    lessonId?: string,
  ) =>
    app.inject({
      method: 'POST',
      url: `/api/v1/dispatches/${dispatch.id}/launch`,
      headers,
      payload: { key: dispatch.key, learnerId, learnerName: 'Ada', lessonId },
    });

  const commit = (attemptId: string, token: string) =>
    app.inject({
      method: 'POST',
      url: `/api/v1/attempts/${attemptId}/commit`,
      headers: { authorization: `Bearer ${token}` },
      payload: { values: { 'cmi.core.lesson_location': 'p2' } },
    });

  it('downloads a valid SCORM package that launches back into the engine', async () => {
    const dispatch = await create('/dispatches', { lessonId: lesson12 });
    expect(dispatch).toMatchObject({
      lessonId: lesson12,
      key: expect.stringMatching(/^dk_/),
      status: 'active',
      allowedDomains: [],
      maxRegistrations: null,
      registrations: 0,
    });

    const res = await send('GET', `/dispatches/${dispatch.id}/download`);
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toBe('application/zip');
    expect(res.headers['content-disposition']).toBe(`attachment; filename="dispatch-${dispatch.id}.zip"`);
    const report = await validateScormPackage(res.rawPayload);
    expect(report).toMatchObject({ valid: true, version: 'SCORM_1_2', errors: [] });

    const zip = new AdmZip(res.rawPayload);
    expect(zip.getEntries().map((e) => e.entryName)).toEqual(['imsmanifest.xml', 'index.html']);
    expect(zip.readAsText('imsmanifest.xml')).toContain('<title>Fire &amp; Exits</title>');
    const loader = zip.readAsText('index.html');
    expect(loader).toContain(`"dispatchId":"${dispatch.id}"`);
    expect(loader).toContain(`"key":"${dispatch.key}"`);
    expect(loader).toContain('"apiBase":"http://localhost:80/api/v1"');
    expect(loader).toContain('"version":"SCORM_1_2"');

    const scorm2004 = await create('/dispatches', { lessonId: lesson2004 });
    const download2004 = await send('GET', `/dispatches/${scorm2004.id}/download`);
    expect(await validateScormPackage(download2004.rawPayload)).toMatchObject({ valid: true, version: 'SCORM_2004_4' });
    expect(new AdmZip(download2004.rawPayload).readAsText('index.html')).toContain('"version":"SCORM_2004_4"');
  });

  it('launches and resumes attempts tagged with the dispatch and portal', async () => {
    const dispatch = await create('/dispatches', { lessonId: lesson2004 });
    const first = await launch(dispatch);
    expect(first.statusCode).toBe(201);
    const { attemptId, token, playUrl } = first.json();
    expect(first.json()).toMatchObject({ resumed: false, version: 'SCORM_2004_4', expiresAt: expect.any(String) });
    expect(playUrl).toBe(
      `http://localhost:80/api/v1/play/${attemptId}?token=${encodeURIComponent(token)}&mirror=1`,
    );

    // Paid lessons need no entitlement: the dispatch is the grant.
    expect(db.tables.attempts[0]).toMatchObject({ dispatchId: dispatch.id, portal: 'acme.lms.example', lessonId: null });
    expect(db.tables.learners[0]).toMatchObject({ externalId: `${dispatch.id}:u-1`, name: 'Ada' });

    const again = await launch(dispatch);
    expect(again.statusCode).toBe(200);
    expect(again.json()).toMatchObject({ attemptId, resumed: true });
    expect((await send('GET', `/dispatches/${dispatch.id}`)).json().registrations).toBe(1);

    const page = await app.inject({ method: 'GET', url: playUrl.replace('http://localhost:80', '') });
    expect(page.statusCode).toBe(200);
    expect(page.body).toContain('"mirror":true');
    const unmirrored = await app.inject({ method: 'GET', url: `/api/v1/play/${attemptId}?token=${encodeURIComponent(token)}` });
    expect(unmirrored.body).not.toContain('"mirror"');

    expect(events.filter((e) => e.type.startsWith('dispatch.')).map((e) => [e.type, e.data])).toEqual([
      ['dispatch.created', { dispatchId: dispatch.id, lessonId: lesson2004, chapterId: null, topicId: null }],
      [
        'dispatch.launched',
        {
          dispatchId: dispatch.id,
          lessonId: lesson2004,
          chapterId: null,
          topicId: null,
          attemptId,
          learnerId: 'u-1',
          portal: 'acme.lms.example',
          resumed: false,
        },
      ],
      [
        'dispatch.launched',
        {
          dispatchId: dispatch.id,
          lessonId: lesson2004,
          chapterId: null,
          topicId: null,
          attemptId,
          learnerId: 'u-1',
          portal: 'acme.lms.example',
          resumed: true,
        },
      ],
    ]);
  });

  it('dispatches a whole topic as one SCO per lesson and tracks each lesson it launches', async () => {
    const topic = await create('/topics', { title: 'Onboarding' });
    const first = await create(`/topics/${topic.id}/chapters`, { title: 'Week 1' });
    await create(`/topics/${topic.id}/chapters`, { title: 'Later' });
    const second = await create(`/topics/${topic.id}/chapters`, { title: 'Week 2' });
    const intro = (await create(`/chapters/${first.id}/lessons`, { courseId: 'course_12', title: 'Intro' })).id;
    const tools = (await create(`/chapters/${second.id}/lessons`, { courseId: 'course_12b', title: 'Tools', accessTier: 'paid' })).id;

    const dispatch = await create('/dispatches', { topicId: topic.id });
    expect(dispatch).toMatchObject({ lessonId: null, topicId: topic.id, groupId: null, status: 'active' });
    expect((await send('GET', `/dispatches?topicId=${topic.id}`)).json().data.map((d: any) => d.id)).toEqual([dispatch.id]);

    const download = await send('GET', `/dispatches/${dispatch.id}/download`);
    expect(download.statusCode).toBe(200);
    expect(await validateScormPackage(download.rawPayload)).toMatchObject({ valid: true, version: 'SCORM_1_2', errors: [] });
    const manifest = new AdmZip(download.rawPayload).readAsText('imsmanifest.xml');
    expect(manifest).toContain('<title>Week 1</title>');
    expect(manifest).toContain(`identifierref="res" parameters="?lesson=${intro}"`);
    expect(manifest).toContain(`identifierref="res" parameters="?lesson=${tools}"`);
    expect(manifest).not.toContain('<title>Later</title>');

    expect((await launch(dispatch)).json()).toMatchObject({ code: 'invalid_request' });
    expect((await launch(dispatch, 'u-1', PORTAL, lesson12)).json().code).toBe('lesson_not_found');
    const ada = await launch(dispatch, 'u-1', PORTAL, intro);
    expect(ada.statusCode).toBe(201);
    // Paid lessons need no entitlement here either.
    const adaTools = (await launch(dispatch, 'u-1', PORTAL, tools)).json();
    expect(adaTools.attemptId).not.toBe(ada.json().attemptId);
    expect(db.tables.attempts.map((a) => [a.courseId, a.dispatchId, a.lessonId])).toEqual([
      ['course_12', dispatch.id, null],
      ['course_12b', dispatch.id, null],
    ]);
    expect(events.filter((e) => e.type === 'dispatch.launched').map((e) => [e.data.lessonId, e.data.topicId])).toEqual([
      [intro, topic.id],
      [tools, topic.id],
    ]);
    expect((await send('GET', `/dispatches/${dispatch.id}`)).json().registrations).toBe(1);

    await app.inject({
      method: 'POST',
      url: `/api/v1/attempts/${ada.json().attemptId}/commit`,
      headers: { authorization: `Bearer ${ada.json().token}` },
      payload: { values: { 'cmi.core.lesson_status': 'completed' } },
    });
    expect((await send('GET', `/analytics/dispatches/${dispatch.id}`)).json()).toMatchObject({
      lessonId: null,
      topicId: topic.id,
      users: 1,
      avgCompletionPct: 50,
    });
    await app.inject({
      method: 'POST',
      url: `/api/v1/attempts/${adaTools.attemptId}/commit`,
      headers: { authorization: `Bearer ${adaTools.token}` },
      payload: { values: { 'cmi.core.lesson_status': 'passed' } },
    });
    expect(events.filter((e) => e.type === 'certificate.issued' && e.data.topicId).map((e) => e.data)).toEqual([
      expect.objectContaining({ topicId: topic.id, dispatchId: dispatch.id, portal: 'acme.lms.example' }),
    ]);

    expect((await send('DELETE', `/topics/${topic.id}`)).statusCode).toBe(204);
    expect((await send('GET', `/dispatches/${dispatch.id}`)).statusCode).toBe(404);
    expect(db.tables.attempts.every((a) => a.dispatchId === null)).toBe(true);
  });

  it('refuses topic dispatches that cannot become one package', async () => {
    expect((await send('POST', '/dispatches', { topicId, lessonId: lesson12 })).statusCode).toBe(400);
    expect((await send('POST', '/dispatches', { topicId: 'missing' })).json().code).toBe('topic_not_found');

    const mixed = await create('/dispatches', { topicId });
    const res = await send('GET', `/dispatches/${mixed.id}/download`);
    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({ code: 'mixed_scorm_versions', details: { versions: ['SCORM_1_2', 'SCORM_2004_4'] } });

    const empty = await create('/dispatches', { topicId: (await create('/topics', { title: 'Empty' })).id });
    expect((await send('GET', `/dispatches/${empty.id}/download`)).json().code).toBe('topic_empty');
  });

  it('dispatches a chapter as one SCO per lesson and launches only its own lessons', async () => {
    const topic = await create('/topics', { title: 'Onboarding' });
    const week1 = await create(`/topics/${topic.id}/chapters`, { title: 'Week 1' });
    const week2 = await create(`/topics/${topic.id}/chapters`, { title: 'Week 2' });
    const intro = (await create(`/chapters/${week1.id}/lessons`, { courseId: 'course_12', title: 'Intro' })).id;
    const tools = (await create(`/chapters/${week1.id}/lessons`, { courseId: 'course_12b', title: 'Tools' })).id;
    const later = (await create(`/chapters/${week2.id}/lessons`, { courseId: 'course_12', title: 'Later' })).id;

    const dispatch = await create('/dispatches', { chapterId: week1.id });
    expect(dispatch).toMatchObject({ lessonId: null, chapterId: week1.id, topicId: null, groupId: null, status: 'active' });
    expect((await send('GET', `/dispatches?chapterId=${week1.id}`)).json().data.map((d: any) => d.id)).toEqual([dispatch.id]);
    expect((await send('GET', `/dispatches?chapterId=${week2.id}`)).json().data).toEqual([]);

    const download = await send('GET', `/dispatches/${dispatch.id}/download`);
    expect(await validateScormPackage(download.rawPayload)).toMatchObject({ valid: true, version: 'SCORM_1_2', errors: [] });
    const manifest = new AdmZip(download.rawPayload).readAsText('imsmanifest.xml');
    expect(manifest).toContain('<title>Week 1</title>');
    expect(manifest).toContain(`parameters="?lesson=${intro}"`);
    expect(manifest).toContain(`parameters="?lesson=${tools}"`);
    expect(manifest).not.toContain(later);

    const missing = await launch(dispatch);
    expect(missing.json()).toMatchObject({ code: 'invalid_request', message: 'lessonId is required to launch a chapter dispatch' });
    expect((await launch(dispatch, 'u-1', PORTAL, later)).json().code).toBe('lesson_not_found');
    const ada = (await launch(dispatch, 'u-1', PORTAL, intro)).json();
    expect((await launch(dispatch, 'u-1', PORTAL, tools)).statusCode).toBe(201);
    expect(events.filter((e) => e.type.startsWith('dispatch.')).map((e) => [e.type, e.data.chapterId, e.data.lessonId])).toEqual([
      ['dispatch.created', week1.id, null],
      ['dispatch.launched', week1.id, intro],
      ['dispatch.launched', week1.id, tools],
    ]);

    await app.inject({
      method: 'POST',
      url: `/api/v1/attempts/${ada.attemptId}/commit`,
      headers: { authorization: `Bearer ${ada.token}` },
      payload: { values: { 'cmi.core.lesson_status': 'completed' } },
    });
    expect((await send('GET', `/analytics/dispatches/${dispatch.id}`)).json()).toMatchObject({
      lessonId: null,
      chapterId: week1.id,
      topicId: null,
      users: 1,
      avgCompletionPct: 50,
    });

    await send('DELETE', `/dispatches/${dispatch.id}`);
    expect(events.at(-1)).toMatchObject({ type: 'dispatch.revoked', data: { chapterId: week1.id } });
    expect((await send('DELETE', `/chapters/${week1.id}`)).statusCode).toBe(204);
    expect((await send('GET', `/dispatches/${dispatch.id}`)).statusCode).toBe(404);
    expect(db.tables.attempts.every((a) => a.dispatchId === null)).toBe(true);
  });

  it('refuses chapter dispatches that mix targets or cannot become one package', async () => {
    const group = await create('/dispatch-groups', { lessonId: lesson12, name: 'Fleet' });
    const basics = db.tables.lessons.find((l) => l.id === lesson12)!.chapterId;
    for (const payload of [
      { chapterId: basics, lessonId: lesson12 },
      { chapterId: basics, topicId },
      { chapterId: basics, groupId: group.id },
    ]) {
      expect((await send('POST', '/dispatches', payload)).statusCode, JSON.stringify(payload)).toBe(400);
    }
    expect((await send('POST', '/dispatches', { chapterId: 'missing' })).json().code).toBe('chapter_not_found');

    const mixed = await create('/dispatches', { chapterId: basics });
    const res = await send('GET', `/dispatches/${mixed.id}/download`);
    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({
      code: 'mixed_scorm_versions',
      message: "The chapter's lessons use different SCORM versions",
      details: { versions: ['SCORM_1_2', 'SCORM_2004_4'] },
    });

    const emptyChapter = await create(`/topics/${topicId}/chapters`, { title: 'Empty' });
    const empty = await create('/dispatches', { chapterId: emptyChapter.id });
    expect((await send('GET', `/dispatches/${empty.id}/download`)).json()).toMatchObject({ code: 'chapter_empty' });
  });

  it('embeds the current release of each course with ?embed=1, packaging a shared course once', async () => {
    db.tables.courseVersions.push({
      id: 'ver_12',
      tenantId: TENANT,
      courseId: 'course_12',
      number: 2,
      storageKey: 'courses/course_12/v2',
      launchUrl: 'courses/course_12/v2/start.html',
      files: [
        { path: 'imsmanifest.xml', sizeBytes: 9, sha256: 'a' },
        { path: 'start.html', sizeBytes: 6, sha256: 'b' },
        { path: 'media/clip one.mp4', sizeBytes: 4, sha256: 'c' },
      ],
    });
    db.tables.courses.find((c) => c.id === 'course_12')!.currentVersionId = 'ver_12';
    storage.files.set('courses/course_12/v2/start.html', Buffer.from('<html>'));
    storage.files.set('courses/course_12/v2/media/clip one.mp4', Buffer.from('mp4!'));

    const chapter = await create(`/topics/${topicId}/chapters`, { title: 'Refresher' });
    const first = (await create(`/chapters/${chapter.id}/lessons`, { courseId: 'course_12', title: 'Exits' })).id;
    const second = (await create(`/chapters/${chapter.id}/lessons`, { courseId: 'course_12', title: 'Exits again' })).id;
    const dispatch = await create('/dispatches', { chapterId: chapter.id });

    const res = await send('GET', `/dispatches/${dispatch.id}/download?embed=1`);
    expect(res.statusCode).toBe(200);
    expect(await validateScormPackage(res.rawPayload)).toMatchObject({ valid: true, version: 'SCORM_1_2', errors: [] });
    const zip = new AdmZip(res.rawPayload);
    expect(zip.getEntries().map((e) => e.entryName)).toEqual([
      'imsmanifest.xml',
      'index.html',
      'content/course_12/start.html',
      'content/course_12/media/clip one.mp4',
    ]);
    expect(zip.readAsText('content/course_12/media/clip one.mp4')).toBe('mp4!');
    expect(zip.readAsText('imsmanifest.xml')).toContain('<file href="content/course_12/start.html"/>');
    const loader = zip.readAsText('index.html');
    expect(loader).toContain(
      `"content":{"${first}":"content/course_12/start.html","${second}":"content/course_12/start.html"}`,
    );

    // What the loader does with it: launch, then load the bridge hydrated for that attempt.
    const started = (await launch(dispatch, 'u-1', PORTAL, second)).json();
    const runtime = await app.inject({
      method: 'GET',
      url: `/api/v1/runtime.js?attemptId=${started.attemptId}&token=${encodeURIComponent(started.token)}`,
    });
    expect(runtime.statusCode).toBe(200);
    expect(runtime.body).toContain(`"cmi.core.student_id":"${dispatch.id}:u-1"`);

    const legacy = (await create(`/chapters/${chapter.id}/lessons`, { courseId: 'course_12b', title: 'Legacy' })).id;
    const plain = await create('/dispatches', { lessonId: legacy });
    const unrecorded = await send('GET', `/dispatches/${plain.id}/download?embed=true`);
    expect(unrecorded.statusCode).toBe(409);
    expect(unrecorded.json()).toMatchObject({ code: 'content_not_embeddable', details: { courseId: 'course_12b' } });

    db.tables.courseVersions.push({
      id: 'ver_12b',
      tenantId: TENANT,
      courseId: 'course_12b',
      number: 1,
      storageKey: 'courses/course_12b',
      launchUrl: 'courses/course_12b/index.html',
      files: [{ path: 'video.mp4', sizeBytes: 2 * 1024 ** 3, sha256: 'd' }],
    });
    db.tables.courses.find((c) => c.id === 'course_12b')!.currentVersionId = 'ver_12b';
    expect((await send('GET', `/dispatches/${plain.id}/download?embed=1`)).json()).toMatchObject({
      code: 'package_too_large',
    });
    expect((await send('GET', `/dispatches/${plain.id}/download`)).statusCode).toBe(200);
  });

  it('stops launches and runtime calls while disabled, and for good once revoked', async () => {
    const dispatch = await create('/dispatches', { lessonId: lesson12 });
    const { attemptId, token } = (await launch(dispatch)).json();
    const native = (await send('POST', '/courses/course_12/attempts', { learnerId: 'u-1' })).json().attemptId;
    expect((await commit(attemptId, token)).statusCode).toBe(200);

    expect((await send('PATCH', `/dispatches/${dispatch.id}`, { enabled: false })).json().status).toBe('disabled');
    const blocked = await commit(attemptId, token);
    expect(blocked.statusCode).toBe(403);
    expect(blocked.json()).toMatchObject({ code: 'dispatch_inactive', details: { dispatchId: dispatch.id, status: 'disabled' } });
    expect((await launch(dispatch)).json()).toMatchObject({ code: 'dispatch_inactive' });
    expect((await send('POST', `/attempts/${native}/commit`, { values: {} })).statusCode).toBe(200);

    await send('PATCH', `/dispatches/${dispatch.id}`, { enabled: true });
    expect((await commit(attemptId, token)).statusCode).toBe(200);

    const revoked = await send('DELETE', `/dispatches/${dispatch.id}`);
    expect(revoked.statusCode).toBe(200);
    expect(revoked.json()).toMatchObject({ status: 'revoked', revokedAt: expect.any(String) });
    expect((await send('DELETE', `/dispatches/${dispatch.id}`)).statusCode).toBe(200);
    for (const res of [
      await commit(attemptId, token),
      await app.inject({ method: 'GET', url: `/api/v1/attempts/${attemptId}/runtime`, headers: { authorization: `Bearer ${token}` } }),
      await launch(dispatch),
    ]) {
      expect(res.statusCode).toBe(403);
      expect(res.json().details).toEqual({ dispatchId: dispatch.id, status: 'revoked' });
    }
    expect((await send('PATCH', `/dispatches/${dispatch.id}`, { enabled: true })).json().code).toBe('dispatch_revoked');
    expect((await send('GET', `/dispatches/${dispatch.id}/download`)).statusCode).toBe(409);
    expect(events.filter((e) => e.type === 'dispatch.revoked')).toHaveLength(1);
  });

  it('enforces the key, allowed domains, registration limit and expiry', async () => {
    const dispatch = await create('/dispatches', {
      lessonId: lesson12,
      allowedDomains: ['LMS.example', 'lms.example'],
      maxRegistrations: 1,
    });
    expect(dispatch.allowedDomains).toEqual(['lms.example']);

    expect((await launch({ ...dispatch, key: 'dk_wrong' })).statusCode).toBe(401);
    expect((await launch({ ...dispatch, id: 'missing' })).statusCode).toBe(404);
    const elsewhere = await launch(dispatch, 'u-1', { origin: 'https://lms.example.evil.test' });
    expect(elsewhere.statusCode).toBe(403);
    expect(elsewhere.json()).toMatchObject({ code: 'domain_not_allowed', details: { portal: 'lms.example.evil.test' } });
    expect((await launch(dispatch, 'u-1', {})).json().code).toBe('domain_not_allowed');
    expect((await launch(dispatch, 'u-1', { referer: 'https://lms.example/course/7' })).statusCode).toBe(201);

    expect((await launch(dispatch, 'u-1')).statusCode).toBe(200);
    const full = await launch(dispatch, 'u-2');
    expect(full.statusCode).toBe(403);
    expect(full.json()).toMatchObject({ code: 'registration_limit_reached', details: { maxRegistrations: 1 } });
    await send('PATCH', `/dispatches/${dispatch.id}`, { maxRegistrations: null });
    expect((await launch(dispatch, 'u-2')).statusCode).toBe(201);

    const rotated = (await send('PATCH', `/dispatches/${dispatch.id}`, { rotateKey: true })).json();
    expect(rotated.key).not.toBe(dispatch.key);
    expect((await launch(dispatch)).statusCode).toBe(401);
    expect((await launch(rotated)).statusCode).toBe(200);

    db.tables.dispatches[0]!.expiresAt = new Date(Date.now() - 1000);
    expect((await launch(rotated)).json()).toMatchObject({ code: 'dispatch_inactive', details: { status: 'expired' } });
    expect((await send('GET', `/dispatches?lessonId=${lesson12}`)).json().data).toEqual([
      expect.objectContaining({ id: dispatch.id, status: 'expired', registrations: 2 }),
    ]);
  });

  it('groups dispatches of a lesson and disables, re-keys and revokes them together', async () => {
    const group = await create('/dispatch-groups', { lessonId: lesson12, name: ' Partner portals ' });
    expect(group).toMatchObject({ lessonId: lesson12, name: 'Partner portals', dispatches: 0, active: 0 });
    const acme = await create('/dispatches', { groupId: group.id });
    const globex = await create('/dispatches', { groupId: group.id, lessonId: lesson12 });
    const loose = await create('/dispatches', { lessonId: lesson12 });
    expect(acme).toMatchObject({ lessonId: lesson12, groupId: group.id });
    expect(loose.groupId).toBeNull();
    expect((await send('GET', `/dispatches?groupId=${group.id}`)).json().data.map((d: any) => d.id)).toEqual(
      expect.arrayContaining([acme.id, globex.id]),
    );
    expect((await send('GET', `/dispatches?groupId=${group.id}`)).json().data).toHaveLength(2);

    expect((await send('PATCH', `/dispatch-groups/${group.id}`, { enabled: false })).json()).toMatchObject({
      dispatches: 2,
      active: 0,
    });
    expect((await launch(acme)).json()).toMatchObject({ code: 'dispatch_inactive', details: { status: 'disabled' } });
    expect((await launch(loose)).statusCode).toBe(201);

    const renamed = await send('PATCH', `/dispatch-groups/${group.id}`, { enabled: true, rotateKeys: true, name: 'Fleet' });
    expect(renamed.json()).toMatchObject({ name: 'Fleet', active: 2 });
    expect((await launch(acme)).statusCode).toBe(401);
    const rekeyed = (await send('GET', `/dispatches/${acme.id}`)).json();
    expect((await launch(rekeyed)).statusCode).toBe(201);

    const revoked = await send('DELETE', `/dispatch-groups/${group.id}`);
    expect(revoked.statusCode).toBe(200);
    expect(revoked.json()).toMatchObject({ dispatches: 2, active: 0 });
    expect((await launch(rekeyed)).json().details).toEqual({ dispatchId: acme.id, status: 'revoked' });
    expect((await send('GET', `/dispatches/${loose.id}`)).json().status).toBe('active');
    await send('DELETE', `/dispatch-groups/${group.id}`);
    expect(events.filter((e) => e.type === 'dispatch.revoked').map((e) => e.data.dispatchId).sort()).toEqual(
      [acme.id, globex.id].sort(),
    );

    // Revoked members are left alone; new dispatches can still join the group.
    await send('PATCH', `/dispatch-groups/${group.id}`, { enabled: false, rotateKeys: true });
    expect((await send('GET', `/dispatches/${acme.id}`)).json()).toMatchObject({ enabled: true, key: rekeyed.key });
    await create('/dispatches', { groupId: group.id });
    expect((await send('GET', `/dispatch-groups?lessonId=${lesson12}`)).json().data).toEqual([
      expect.objectContaining({ id: group.id, dispatches: 3, active: 1 }),
    ]);
  });

  it('reports users, completion and certificates per portal and across a group', async () => {
    const group = await create('/dispatch-groups', { lessonId: lesson2004, name: 'Fleet' });
    const acme = await create('/dispatches', { groupId: group.id });
    const globex = await create('/dispatches', { groupId: group.id });
    const idle = await create('/dispatches', { groupId: group.id });
    const commit2004 = (attempt: { attemptId: string; token: string }, values: Record<string, string>) =>
      app.inject({
        method: 'POST',
        url: `/api/v1/attempts/${attempt.attemptId}/commit`,
        headers: { authorization: `Bearer ${attempt.token}` },
        payload: { values },
      });

    const ada = (await launch(acme, 'u-1')).json();
    await commit2004(ada, { 'cmi.progress_measure': '0.4', 'cmi.completion_status': 'incomplete' });
    await commit2004(ada, { 'cmi.completion_status': 'completed', 'cmi.success_status': 'passed' });
    await commit2004(ada, { 'cmi.location': 'end' });
    const bob = (await launch(acme, 'u-2')).json();
    await commit2004(bob, { 'cmi.progress_measure': '0.5', 'cmi.completion_status': 'incomplete' });
    await launch(globex, 'u-1', { referer: 'https://lms.globex.example/learn' });

    const perPortal = await send('GET', `/analytics/dispatches/${acme.id}`);
    expect(perPortal.statusCode).toBe(200);
    expect(perPortal.json()).toEqual({
      dispatchId: acme.id,
      lessonId: lesson2004,
      chapterId: null,
      topicId: null,
      groupId: group.id,
      portal: 'acme.lms.example',
      users: 2,
      avgCompletionPct: 75,
      certificatesIssued: 1,
    });

    const fleet = (await send('GET', `/analytics/dispatch-groups/${group.id}`)).json();
    expect(fleet).toEqual({
      groupId: group.id,
      lessonId: lesson2004,
      chapterId: null,
      topicId: null,
      totals: { portals: 3, users: 3, avgCompletionPct: 50, certificatesIssued: 1 },
      portals: [
        { dispatchId: acme.id, portal: 'acme.lms.example', users: 2, avgCompletionPct: 75, certificatesIssued: 1 },
        { dispatchId: globex.id, portal: 'lms.globex.example', users: 1, avgCompletionPct: 0, certificatesIssued: 0 },
        { dispatchId: idle.id, portal: null, users: 0, avgCompletionPct: 0, certificatesIssued: 0 },
      ],
    });

    db.tables.certificates[0]!.revokedAt = new Date();
    expect((await send('GET', `/analytics/dispatches/${acme.id}`)).json().certificatesIssued).toBe(0);

    expect(events.filter((e) => e.type === 'dispatch.completed').map((e) => e.data)).toEqual([
      {
        dispatchId: acme.id,
        attemptId: ada.attemptId,
        courseId: 'course_2004',
        learnerId: 'u-1',
        portal: 'acme.lms.example',
        successStatus: 'PASSED',
      },
    ]);
    expect(events.filter((e) => e.type === 'certificate.issued').map((e) => e.data)).toEqual([
      expect.objectContaining({ attemptId: ada.attemptId, dispatchId: acme.id, portal: 'acme.lms.example' }),
    ]);
  });

  it('groups dispatches of a topic and averages its portals over the topic courses', async () => {
    const group = await create('/dispatch-groups', { topicId, name: 'Topic fleet' });
    expect(group).toMatchObject({ lessonId: null, chapterId: null, topicId, name: 'Topic fleet', dispatches: 0, active: 0 });
    const acme = await create('/dispatches', { groupId: group.id });
    const globex = await create('/dispatches', { groupId: group.id, topicId });
    expect(acme).toMatchObject({ lessonId: null, topicId, groupId: group.id });
    expect((await send('GET', `/dispatch-groups?topicId=${topicId}`)).json().data).toEqual([
      expect.objectContaining({ id: group.id, dispatches: 2, active: 2 }),
    ]);
    expect((await send('GET', `/dispatch-groups?lessonId=${lesson12}`)).json().data).toEqual([]);

    const ada = (await launch(acme, 'u-1', PORTAL, lesson12)).json();
    await app.inject({
      method: 'POST',
      url: `/api/v1/attempts/${ada.attemptId}/commit`,
      headers: { authorization: `Bearer ${ada.token}` },
      payload: { values: { 'cmi.core.lesson_status': 'completed' } },
    });
    expect((await launch(globex, 'u-2', { referer: 'https://lms.globex.example/' }, lesson2004)).statusCode).toBe(201);

    expect((await send('GET', `/analytics/dispatch-groups/${group.id}`)).json()).toEqual({
      groupId: group.id,
      lessonId: null,
      chapterId: null,
      topicId,
      totals: { portals: 2, users: 2, avgCompletionPct: 25, certificatesIssued: 1 },
      portals: [
        { dispatchId: acme.id, portal: 'acme.lms.example', users: 1, avgCompletionPct: 50, certificatesIssued: 1 },
        { dispatchId: globex.id, portal: 'lms.globex.example', users: 1, avgCompletionPct: 0, certificatesIssued: 0 },
      ],
    });

    await send('PATCH', `/dispatch-groups/${group.id}`, { enabled: false });
    expect((await launch(acme, 'u-1', PORTAL, lesson12)).json()).toMatchObject({ code: 'dispatch_inactive' });

    expect((await send('DELETE', `/topics/${topicId}`)).statusCode).toBe(204);
    expect((await send('GET', `/dispatch-groups/${group.id}`)).statusCode).toBe(404);
  });

  it('groups dispatches of a chapter and averages its portals over the chapter courses', async () => {
    const basics = db.tables.lessons.find((l) => l.id === lesson12)!.chapterId;
    const group = await create('/dispatch-groups', { chapterId: basics, name: 'Chapter fleet' });
    expect(group).toMatchObject({ lessonId: null, chapterId: basics, topicId: null, dispatches: 0, active: 0 });
    const acme = await create('/dispatches', { groupId: group.id });
    const globex = await create('/dispatches', { groupId: group.id, chapterId: basics });
    expect(acme).toMatchObject({ lessonId: null, chapterId: basics, topicId: null, groupId: group.id });
    expect((await send('GET', `/dispatch-groups?chapterId=${basics}`)).json().data).toEqual([
      expect.objectContaining({ id: group.id, dispatches: 2, active: 2 }),
    ]);
    expect((await send('GET', `/dispatch-groups?topicId=${topicId}`)).json().data).toEqual([]);

    const ada = (await launch(acme, 'u-1', PORTAL, lesson12)).json();
    await app.inject({
      method: 'POST',
      url: `/api/v1/attempts/${ada.attemptId}/commit`,
      headers: { authorization: `Bearer ${ada.token}` },
      payload: { values: { 'cmi.core.lesson_status': 'completed' } },
    });
    expect((await launch(globex, 'u-2', { referer: 'https://lms.globex.example/' }, lesson2004)).statusCode).toBe(201);

    expect((await send('GET', `/analytics/dispatch-groups/${group.id}`)).json()).toEqual({
      groupId: group.id,
      lessonId: null,
      chapterId: basics,
      topicId: null,
      totals: { portals: 2, users: 2, avgCompletionPct: 25, certificatesIssued: 1 },
      portals: [
        { dispatchId: acme.id, portal: 'acme.lms.example', users: 1, avgCompletionPct: 50, certificatesIssued: 1 },
        { dispatchId: globex.id, portal: 'lms.globex.example', users: 1, avgCompletionPct: 0, certificatesIssued: 0 },
      ],
    });

    await send('PATCH', `/dispatch-groups/${group.id}`, { enabled: false });
    expect((await launch(globex, 'u-2', PORTAL, lesson2004)).json()).toMatchObject({ code: 'dispatch_inactive' });

    expect((await send('DELETE', `/chapters/${basics}`)).statusCode).toBe(204);
    expect((await send('GET', `/dispatch-groups/${group.id}`)).statusCode).toBe(404);
  });

  it('emits dispatch.completed only for dispatched attempts that complete without failing', async () => {
    const dispatch = await create('/dispatches', { lessonId: lesson12 });
    const failed = (await launch(dispatch, 'u-1')).json();
    const passed = (await launch(dispatch, 'u-2')).json();
    const native = (await send('POST', '/courses/course_12/attempts', { learnerId: 'u-3' })).json();
    const status = (attemptId: string, token: string | undefined, value: string) =>
      app.inject({
        method: 'POST',
        url: `/api/v1/attempts/${attemptId}/commit`,
        headers: token ? { authorization: `Bearer ${token}` } : apiKey,
        payload: { values: { 'cmi.core.lesson_status': value } },
      });
    await status(failed.attemptId, failed.token, 'failed');
    await status(passed.attemptId, passed.token, 'passed');
    await status(native.attemptId, undefined, 'passed');

    expect(events.filter((e) => e.type === 'dispatch.completed').map((e) => e.data)).toEqual([
      expect.objectContaining({ attemptId: passed.attemptId, learnerId: 'u-2', successStatus: 'PASSED' }),
    ]);
    expect((await send('GET', '/analytics/dispatches/missing')).json().code).toBe('dispatch_not_found');
    expect((await send('GET', '/analytics/dispatch-groups/missing')).statusCode).toBe(404);
  });

  it('validates dispatch groups', async () => {
    const basics = db.tables.lessons.find((l) => l.id === lesson12)!.chapterId;
    for (const payload of [
      { name: 'x' },
      { lessonId: lesson12 },
      { lessonId: lesson12, name: 'x'.repeat(201) },
      { lessonId: lesson12, topicId, name: 'x' },
      { chapterId: basics, topicId, name: 'x' },
    ]) {
      expect((await send('POST', '/dispatch-groups', payload)).statusCode, JSON.stringify(payload)).toBe(400);
    }
    expect((await send('POST', '/dispatch-groups', { lessonId: 'missing', name: 'x' })).json().code).toBe('lesson_not_found');
    expect((await send('POST', '/dispatch-groups', { chapterId: 'missing', name: 'x' })).json().code).toBe('chapter_not_found');
    expect((await send('POST', '/dispatch-groups', { topicId: 'missing', name: 'x' })).json().code).toBe('topic_not_found');
    const group = await create('/dispatch-groups', { lessonId: lesson12, name: 'Fleet' });
    const topicGroup = await create('/dispatch-groups', { topicId, name: 'Topic fleet' });
    const chapterGroup = await create('/dispatch-groups', { chapterId: basics, name: 'Chapter fleet' });

    const wrongLesson = await send('POST', '/dispatches', { groupId: group.id, lessonId: lesson2004 });
    expect(wrongLesson.statusCode).toBe(400);
    expect(wrongLesson.json().message).toBe("lessonId must be the dispatch group's lesson");
    const otherTopic = (await create('/topics', { title: 'Other' })).id;
    const otherChapter = (await create(`/topics/${topicId}/chapters`, { title: 'Other' })).id;
    const wrongChapter = await send('POST', '/dispatches', { groupId: chapterGroup.id, chapterId: otherChapter });
    expect(wrongChapter.json()).toMatchObject({ code: 'invalid_request', message: "chapterId must be the dispatch group's chapter" });
    for (const payload of [
      { groupId: group.id, topicId },
      { groupId: topicGroup.id, topicId: otherTopic },
      { groupId: topicGroup.id, lessonId: lesson12 },
      { groupId: topicGroup.id, chapterId: basics },
      { groupId: chapterGroup.id, topicId },
      { groupId: chapterGroup.id, lessonId: lesson12 },
    ]) {
      expect((await send('POST', '/dispatches', payload)).statusCode, JSON.stringify(payload)).toBe(400);
    }
    expect((await send('POST', '/dispatches', { groupId: 7 })).statusCode).toBe(400);
    expect((await send('POST', '/dispatches', { groupId: 'missing' })).json().code).toBe('dispatch_group_not_found');
    expect((await send('GET', '/dispatch-groups/missing')).statusCode).toBe(404);
    expect((await send('PATCH', `/dispatch-groups/${group.id}`, { rotateKeys: 'yes' })).statusCode).toBe(400);
    expect((await send('PATCH', `/dispatch-groups/${group.id}`, { name: '' })).statusCode).toBe(400);

    const dispatch = await create('/dispatches', { groupId: group.id });
    expect((await send('DELETE', `/lessons/${lesson12}`)).statusCode).toBe(204);
    expect((await send('GET', `/dispatch-groups/${group.id}`)).statusCode).toBe(404);
    expect((await send('GET', `/dispatches/${dispatch.id}`)).statusCode).toBe(404);
  });

  it('validates requests and drops dispatches with their lesson', async () => {
    const bad = [
      {},
      { lessonId: lesson12, allowedDomains: 'lms.example' },
      { lessonId: lesson12, allowedDomains: ['https://lms.example'] },
      { lessonId: lesson12, maxRegistrations: 0 },
      { lessonId: lesson12, maxRegistrations: 1.5 },
      { lessonId: lesson12, expiresAt: '2001-01-01T00:00:00Z' },
    ];
    for (const payload of bad) {
      const res = await send('POST', '/dispatches', payload);
      expect(res.statusCode, JSON.stringify(payload)).toBe(400);
    }
    expect((await send('POST', '/dispatches', { lessonId: 'missing' })).json().code).toBe('lesson_not_found');
    expect((await app.inject({ method: 'GET', url: '/api/v1/dispatches' })).statusCode).toBe(401);

    const dispatch = await create('/dispatches', { lessonId: lesson12 });
    expect((await send('PATCH', `/dispatches/${dispatch.id}`, { enabled: 'no' })).statusCode).toBe(400);
    expect((await send('PATCH', `/dispatches/${dispatch.id}`, { rotateKey: 1 })).statusCode).toBe(400);
    expect((await send('PATCH', '/dispatches/missing', { enabled: false })).statusCode).toBe(404);
    expect((await launch(dispatch, ' ')).statusCode).toBe(400);
    const { attemptId } = (await launch(dispatch)).json();

    expect((await send('DELETE', `/lessons/${lesson12}`)).statusCode).toBe(204);
    expect((await send('GET', `/dispatches/${dispatch.id}`)).statusCode).toBe(404);
    expect(db.tables.attempts.find((a) => a.id === attemptId)).toMatchObject({ dispatchId: null });
  });
});
