/**
 * Topic completion through the real app: lessons finished by SCORM attempts,
 * a final exam passed through the exam API, the lesson / chapter / topic
 * completed events, learner progress and the topic certificate.
 */
import { afterEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';

import { buildApp } from '../../src/http/app.js';
import type { WebhookDispatcher } from '../../src/webhooks/index.js';
import { createTestEnv } from '../helpers/test-env.js';
import { MemoryStorage } from '../helpers/memory-storage.js';
import { createMemoryDb, type MemoryDb } from '../helpers/memory-db.js';

const TENANT = 'tenant_completion';
const API_KEY = 'sk_test_completion';
const apiKey = { 'x-api-key': API_KEY };

const QUESTIONS = [{ id: 'q1', type: 'true_false', prompt: 'Block fire exits?', answer: false }];

describe('topic completion', () => {
  let app: FastifyInstance;
  let db: MemoryDb;
  let events: Array<{ type: string; data: Record<string, any> }>;
  let topicId: string;
  let chapterId: string;
  let examId: string;
  let lessonIds: string[];

  async function start(env = createTestEnv()) {
    db = createMemoryDb({ tenantId: TENANT, apiKey: API_KEY });
    events = [];
    const webhooks = {
      enqueue: async ({ type, data }: { type: string; data: Record<string, any> }) => events.push({ type, data }),
      start: () => undefined,
      stop: async () => undefined,
    } as unknown as WebhookDispatcher;
    app = await buildApp({ env, prisma: db.prisma, storage: new MemoryStorage(), webhooks });
    await app.ready();
    for (const [id, title] of [
      ['course_1', 'Exits'],
      ['course_2', 'Extinguishers'],
    ]) {
      db.tables.courses.push({ id, tenantId: TENANT, title, scormVersion: 'SCORM_2004_4', masteryScore: null });
    }

    topicId = (await create('/topics', { title: 'Fire Safety' })).id;
    chapterId = (await create(`/topics/${topicId}/chapters`, { title: 'Basics' })).id;
    lessonIds = [
      (await create(`/chapters/${chapterId}/lessons`, { courseId: 'course_1' })).id,
      (await create(`/chapters/${chapterId}/lessons`, { courseId: 'course_2' })).id,
    ];
    examId = (
      await create('/exams', {
        scope: 'topic',
        parentId: topicId,
        title: 'Final',
        questions: QUESTIONS,
        passingScore: 100,
        accessTier: 'free',
      })
    ).id;
  }

  afterEach(async () => app.close());

  const send = (method: 'POST' | 'GET', url: string, payload?: object) =>
    app.inject({ method, url: `/api/v1${url}`, headers: apiKey, ...(payload ? { payload } : {}) });

  async function create(url: string, payload: object) {
    const res = await send('POST', url, payload);
    expect(res.statusCode, res.body).toBe(201);
    return res.json();
  }

  async function finishCourse(courseId: string, values: Record<string, string> = {}) {
    const started = await send('POST', `/courses/${courseId}/attempts`, {
      learnerId: 'learner-1',
      learnerName: 'Grace Hopper',
      restart: true,
    });
    const attemptId = started.json().attemptId as string;
    const commit = (payload: object) => send('POST', `/attempts/${attemptId}/commit`, payload);
    await commit({ values: { 'cmi.completion_status': 'completed', ...values } });
    await commit({ values: { 'cmi.exit': 'normal' }, terminate: true });
    await app.events.idle();
    return attemptId;
  }

  async function takeExam(pass: boolean) {
    const res = await send('POST', `/exams/${examId}/attempts`, { learnerId: 'learner-1', answers: { q1: !pass } });
    expect(res.json().passed).toBe(pass);
    await app.events.idle();
  }

  const completionEvents = () =>
    events
      .filter((e) => e.type.endsWith('.completed') && e.type !== 'course.completed')
      .map((e) => [e.type, e.data.lessonId ?? e.data.chapterId ?? e.data.topicId]);

  it('completes lessons, the chapter and the topic once each, then issues the topic certificate', async () => {
    await start();
    const first = await finishCourse('course_1');
    expect(completionEvents()).toEqual([['lesson.completed', lessonIds[0]]]);
    expect(events.find((e) => e.type === 'lesson.completed')!.data).toMatchObject({
      chapterId,
      topicId,
      courseId: 'course_1',
      attemptId: first,
      learnerId: 'learner-1',
    });

    // Finishing the same course again, or failing the other, completes nothing new.
    await finishCourse('course_1');
    await finishCourse('course_2', { 'cmi.success_status': 'failed' });
    expect(completionEvents()).toHaveLength(1);

    await finishCourse('course_2', { 'cmi.success_status': 'passed' });
    expect(completionEvents()).toEqual([
      ['lesson.completed', lessonIds[0]],
      ['lesson.completed', lessonIds[1]],
      ['chapter.completed', chapterId],
    ]);

    const progress = (await send('GET', `/topics/${topicId}/progress?learnerId=learner-1`)).json();
    expect(progress).toMatchObject({
      completed: false,
      lessonsCompleted: 2,
      lessonsTotal: 2,
      finalExam: { examId, passed: false },
      chapters: [{ chapterId, completed: true }],
    });
    const early = await send('POST', `/topics/${topicId}/certificate`, { learnerId: 'learner-1' });
    expect(early.statusCode).toBe(409);
    expect(early.json().code).toBe('topic_not_completed');

    await takeExam(true);
    await takeExam(true);
    expect(completionEvents().slice(3)).toEqual([['topic.completed', topicId]]);
    expect(events.find((e) => e.type === 'topic.completed')!.data).toMatchObject({ learnerId: 'learner-1', score: 100 });

    const topicCertificates = db.tables.certificates.filter((c) => c.topicId === topicId);
    expect(topicCertificates).toHaveLength(1);
    const issued = events.filter((e) => e.type === 'certificate.issued' && e.data.topicId === topicId);
    expect(issued).toHaveLength(1);
    expect(issued[0]!.data).toMatchObject({
      attemptId: null,
      courseId: null,
      learnerName: 'Grace Hopper',
      courseTitle: 'Fire Safety',
      scorePercent: 100,
    });

    const certificate = (await send('GET', `/topics/${topicId}/certificate/learner-1`)).json();
    expect(certificate).toMatchObject({ id: topicCertificates[0]!.id, topicId, status: 'valid' });
    expect(certificate.completedAt).toBe((await send('GET', `/topics/${topicId}/progress?learnerId=learner-1`)).json().completedAt);
    const pdf = await send('GET', certificate.pdfUrl.replace('/api/v1', ''));
    expect(pdf.statusCode).toBe(200);
    expect(pdf.headers['content-type']).toBe('application/pdf');
    expect((await send('GET', `/certificates/verify/${certificate.serial}`)).json()).toMatchObject({
      valid: true,
      courseTitle: 'Fire Safety',
    });
    expect((await send('GET', `/certificates?topicId=${topicId}`)).json().data).toHaveLength(1);

    const again = await send('POST', `/topics/${topicId}/certificate`, { learnerId: 'learner-1' });
    expect(again.statusCode).toBe(200);
    expect(again.json().id).toBe(certificate.id);
  });

  it('re-issues the topic certificate only while the topic is still completed', async () => {
    await start();
    await finishCourse('course_1');
    await finishCourse('course_2');
    await takeExam(true);
    const certificate = (await send('GET', `/topics/${topicId}/certificate/learner-1`)).json();
    await send('POST', `/certificates/${certificate.id}/revoke`, { reason: 'Name misspelt' });
    db.tables.learners.find((l) => l.externalId === 'learner-1')!.name = 'Grace B. Hopper';

    const reissued = await send('POST', `/certificates/${certificate.id}/reissue`);
    expect(reissued.statusCode).toBe(200);
    expect(reissued.json()).toMatchObject({
      id: certificate.id,
      topicId,
      status: 'valid',
      learnerName: 'Grace B. Hopper',
      courseTitle: 'Fire Safety',
      scorePercent: 100,
      completedAt: certificate.completedAt,
    });
    expect(reissued.json().serial).not.toBe(certificate.serial);

    // A lesson added since leaves the learner short of completion.
    db.tables.courses.push({ id: 'course_3', tenantId: TENANT, title: 'Alarms', scormVersion: 'SCORM_2004_4', masteryScore: null });
    await create(`/chapters/${chapterId}/lessons`, { courseId: 'course_3' });
    const refused = await send('POST', `/certificates/${certificate.id}/reissue`);
    expect(refused.statusCode).toBe(409);
    expect(refused.json().code).toBe('topic_not_completed');
  });

  it('still reports completion with certificates off', async () => {
    await start(createTestEnv({ CERTIFICATES_ENABLED: false }));
    await takeExam(false);
    await finishCourse('course_1');
    await finishCourse('course_2');
    expect(completionEvents().map(([type]) => type)).not.toContain('topic.completed');
    await takeExam(true);

    expect(completionEvents().map(([type]) => type)).toEqual([
      'lesson.completed',
      'lesson.completed',
      'chapter.completed',
      'topic.completed',
    ]);
    expect(db.tables.certificates).toHaveLength(0);
    expect((await send('GET', `/topics/${topicId}/certificate/learner-1`)).statusCode).toBe(404);
  });

  it('validates progress and certificate requests', async () => {
    await start();
    expect((await send('GET', `/topics/${topicId}/progress`)).statusCode).toBe(400);
    expect((await send('GET', '/topics/missing/progress?learnerId=learner-1')).json().code).toBe('topic_not_found');
    expect((await send('POST', `/topics/${topicId}/certificate`, {})).statusCode).toBe(400);
    const none = await send('GET', `/topics/${topicId}/certificate/nobody`);
    expect(none.statusCode).toBe(404);
    expect(none.json().code).toBe('certificate_not_found');

    // A learner who never started anything has no progress, not an error.
    expect((await send('GET', `/topics/${topicId}/progress?learnerId=nobody`)).json()).toMatchObject({
      completed: false,
      lessonsCompleted: 0,
      chapters: [{ lessons: [{ completed: false }, { completed: false }] }],
    });
  });
});
