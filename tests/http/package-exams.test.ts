/**
 * Exams delivered as SCORM packages through the real app: finished launches
 * recorded as exam attempts with the package's score and pass/fail, launch
 * gating (entitlement, maxAttempts), topic completion and validation.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';

import { buildApp } from '../../src/http/app.js';
import type { WebhookDispatcher } from '../../src/webhooks/index.js';
import { createTestEnv } from '../helpers/test-env.js';
import { MemoryStorage } from '../helpers/memory-storage.js';
import { createMemoryDb, type MemoryDb } from '../helpers/memory-db.js';

const TENANT = 'tenant_package_exams';
const API_KEY = 'sk_test_package_exams';
const apiKey = { 'x-api-key': API_KEY };

describe('package exams', () => {
  let app: FastifyInstance;
  let db: MemoryDb;
  let events: Array<{ type: string; data: Record<string, any> }>;
  let topicId: string;
  let chapterId: string;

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
      { id: 'exam_2004', tenantId: TENANT, title: 'Final (2004)', scormVersion: 'SCORM_2004_4', masteryScore: null },
      { id: 'exam_12', tenantId: TENANT, title: 'Final (1.2)', scormVersion: 'SCORM_12', masteryScore: null },
    );

    topicId = (await create('/topics', { title: 'Data Protection' })).id;
    chapterId = (await create(`/topics/${topicId}/chapters`, { title: 'Basics' })).id;
  });

  afterEach(async () => {
    await app.close();
  });

  const send = (method: 'POST' | 'PATCH' | 'DELETE' | 'GET', url: string, payload?: object) =>
    app.inject({ method, url: `/api/v1${url}`, headers: apiKey, ...(payload ? { payload } : {}) });

  async function create(url: string, payload: object) {
    const res = await send('POST', url, payload);
    expect(res.statusCode, res.body).toBe(201);
    return res.json();
  }

  const finalExam = (courseId: string, extra: object = {}) =>
    create('/exams', { scope: 'topic', parentId: topicId, title: 'Final', courseId, passingScore: 80, ...extra });

  const launch = (courseId: string) => send('POST', `/courses/${courseId}/attempts`, { learnerId: 'learner-1' });

  async function takePackage(courseId: string, values: Record<string, string>, exit = 'normal') {
    const started = await launch(courseId);
    expect(started.statusCode, started.body).toBeLessThan(300);
    const attemptId = started.json().attemptId as string;
    const exitKey = courseId === 'exam_12' ? 'cmi.core.exit' : 'cmi.exit';
    await send('POST', `/attempts/${attemptId}/commit`, { values: { ...values, [exitKey]: exit }, terminate: true });
    await app.events.idle();
    return attemptId;
  }

  const examEvents = () => events.filter((e) => e.type.startsWith('exam.'));

  it('records every finished launch as an exam attempt and completes the topic on a pass', async () => {
    const exam = await finalExam('exam_2004', { accessTier: 'free' });
    expect(exam).toMatchObject({ courseId: 'exam_2004', questions: [], passingScore: 80 });

    const failed = await takePackage('exam_2004', { 'cmi.completion_status': 'completed', 'cmi.score.scaled': '0.6' });
    expect(examEvents()).toEqual([
      {
        type: 'exam.failed',
        data: expect.objectContaining({ examId: exam.id, attemptId: failed, learnerId: 'learner-1', score: 60 }),
      },
    ]);

    // A suspended session isn't graded until the attempt finishes.
    await takePackage('exam_2004', { 'cmi.completion_status': 'incomplete' }, 'suspend');
    expect(db.tables.examAttempts).toHaveLength(1);

    const passed = await takePackage('exam_2004', { 'cmi.completion_status': 'completed', 'cmi.score.scaled': '0.9' });
    expect(examEvents().map((e) => e.type)).toEqual(['exam.failed', 'exam.passed']);
    expect(events.find((e) => e.type === 'topic.completed')!.data).toMatchObject({ learnerId: 'learner-1', score: 90 });

    const attempts = (await send('GET', `/exams/${exam.id}/attempts?learnerId=learner-1`)).json().data;
    expect(attempts.map((a: any) => [a.number, a.attemptId, a.score, a.passed, a.results])).toEqual([
      [2, passed, 90, true, []],
      [1, failed, 60, false, []],
    ]);
  });

  it("trusts a SCORM 1.2 package's own passed/failed over the passing score", async () => {
    const exam = await finalExam('exam_12', { accessTier: 'free' });

    await takePackage('exam_12', { 'cmi.core.lesson_status': 'failed', 'cmi.core.score.raw': '95' });
    await takePackage('exam_12', { 'cmi.core.lesson_status': 'passed' });
    expect(examEvents().map((e) => [e.type, e.data.score])).toEqual([
      ['exam.failed', 95],
      ['exam.passed', null],
    ]);

    const progress = (await send('GET', `/topics/${topicId}/progress?learnerId=learner-1`)).json();
    expect(progress).toMatchObject({ completed: true, finalExam: { examId: exam.id, passed: true, score: null } });
  });

  it('emits quiz.failed when a chapter quiz package fails', async () => {
    const quiz = await create('/exams', {
      scope: 'chapter',
      parentId: chapterId,
      title: 'Quiz',
      courseId: 'exam_12',
      passingScore: 80,
      accessTier: 'free',
    });

    const failed = await takePackage('exam_12', { 'cmi.core.lesson_status': 'failed', 'cmi.core.score.raw': '40' });
    await takePackage('exam_12', { 'cmi.core.lesson_status': 'passed', 'cmi.core.score.raw': '90' });
    expect(events.filter((e) => e.type === 'quiz.failed')).toEqual([
      {
        type: 'quiz.failed',
        data: expect.objectContaining({ examId: quiz.id, scope: 'chapter', chapterId, attemptId: failed, score: 40 }),
      },
    ]);
  });

  it('gates launches of a paid package exam and stops them after maxAttempts', async () => {
    const exam = await finalExam('exam_2004', { maxAttempts: 1 });

    const locked = await launch('exam_2004');
    expect(locked.statusCode).toBe(403);
    expect(locked.json()).toMatchObject({ code: 'locked', details: { examId: exam.id, topicId } });
    expect(db.tables.attempts).toHaveLength(0);

    await create('/entitlements', { learnerId: 'learner-1', topicId, source: 'stripe' });
    await takePackage('exam_2004', { 'cmi.completion_status': 'completed', 'cmi.score.scaled': '0.5' });

    const spent = await launch('exam_2004');
    expect(spent.statusCode).toBe(409);
    expect(spent.json()).toMatchObject({ code: 'max_attempts_reached', details: { examId: exam.id, maxAttempts: 1 } });
  });

  it('validates package exams', async () => {
    const withQuestions = await send('POST', '/exams', {
      scope: 'topic',
      parentId: topicId,
      title: 'Final',
      courseId: 'exam_2004',
      questions: [{ id: 'q1', type: 'true_false', prompt: 'Sure?', answer: true }],
      passingScore: 80,
    });
    expect(withQuestions.statusCode).toBe(400);
    const unknown = await send('POST', '/exams', {
      scope: 'topic',
      parentId: topicId,
      title: 'Final',
      courseId: 'nope',
      passingScore: 80,
    });
    expect(unknown.json().code).toBe('course_not_found');

    const exam = await finalExam('exam_2004');
    const reused = await send('POST', '/exams', {
      scope: 'chapter',
      parentId: chapterId,
      title: 'Quiz',
      courseId: 'exam_2004',
      passingScore: 80,
    });
    expect(reused.statusCode).toBe(409);
    expect(reused.json().code).toBe('exam_exists');

    const submitted = await send('POST', `/exams/${exam.id}/attempts`, { learnerId: 'learner-1', answers: {} });
    expect(submitted.statusCode).toBe(409);
    expect(submitted.json()).toMatchObject({ code: 'package_exam', details: { courseId: 'exam_2004' } });
    expect((await send('PATCH', `/exams/${exam.id}`, { questions: [] })).statusCode).toBe(400);

    const deleted = await send('DELETE', '/courses/exam_2004');
    expect(deleted.statusCode).toBe(409);
    expect(deleted.json().code).toBe('course_in_use');
  });
});
