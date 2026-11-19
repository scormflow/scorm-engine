/**
 * Engine-graded exams through the real app: authoring a chapter quiz and a
 * topic final exam, submitting answers, attempt limits, entitlement gating
 * and the exam.passed / exam.failed events.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';

import { buildApp } from '../../src/http/app.js';
import type { WebhookDispatcher } from '../../src/webhooks/index.js';
import { createTestEnv } from '../helpers/test-env.js';
import { MemoryStorage } from '../helpers/memory-storage.js';
import { createMemoryDb, type MemoryDb } from '../helpers/memory-db.js';

const TENANT = 'tenant_exams';
const API_KEY = 'sk_test_exams';
const apiKey = { 'x-api-key': API_KEY };

const QUESTIONS = [
  {
    id: 'q1',
    type: 'single_choice',
    prompt: 'Who may see personal data?',
    options: [
      { id: 'anyone', text: 'Anyone' },
      { id: 'need', text: 'Only those who need it' },
    ],
    answer: 'need',
  },
  { id: 'q2', type: 'true_false', prompt: 'Passwords may be shared.', answer: false },
  { id: 'q3', type: 'short_answer', prompt: 'Name the EU regulation.', answer: ['GDPR'], points: 2 },
];

describe('exams', () => {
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

  const submit = (examId: string, answers: object, learnerId = 'learner-1') =>
    send('POST', `/exams/${examId}/attempts`, { learnerId, answers });

  it('grades a free chapter quiz and hides answers from the learner view', async () => {
    const quiz = await create('/exams', {
      scope: 'chapter',
      parentId: chapterId,
      title: 'Basics quiz',
      questions: QUESTIONS,
      passingScore: 75,
      accessTier: 'free',
    });
    expect(quiz).toMatchObject({ scope: 'chapter', topicId, chapterId, accessTier: 'free', maxAttempts: null });
    expect(quiz.questions[0].answer).toBe('need');

    const paper = (await send('GET', `/exams/${quiz.id}`)).json();
    expect(paper.questions.map((q: any) => 'answer' in q)).toEqual([false, false, false]);
    expect((await send('GET', `/exams/${quiz.id}?includeAnswers=true`)).json().questions[2].answer).toEqual(['GDPR']);

    const failed = await submit(quiz.id, { q1: 'need', q2: true });
    expect(failed.statusCode).toBe(201);
    expect(failed.json()).toMatchObject({ number: 1, score: 25, passed: false });

    const passed = (await submit(quiz.id, { q1: 'need', q2: false, q3: ' gdpr ' })).json();
    expect(passed).toMatchObject({ number: 2, score: 100, passed: true });
    expect(passed.results[2]).toEqual({ questionId: 'q3', correct: true, points: 2, earned: 2 });

    expect(events.filter((e) => e.type.startsWith('exam.')).map((e) => [e.type, e.data.number])).toEqual([
      ['exam.failed', 1],
      ['exam.passed', 2],
    ]);
    expect(events.filter((e) => e.type === 'exam.passed').at(-1)!.data).toMatchObject({
      examId: quiz.id,
      scope: 'chapter',
      topicId,
      chapterId,
      passingScore: 75,
    });
    expect(events.filter((e) => e.type === 'quiz.failed')).toEqual([
      {
        type: 'quiz.failed',
        data: expect.objectContaining({ examId: quiz.id, scope: 'chapter', chapterId, number: 1, score: 25 }),
      },
    ]);

    const history = (await send('GET', `/exams/${quiz.id}/attempts?learnerId=learner-1`)).json();
    expect(history.data.map((a: any) => a.number)).toEqual([2, 1]);
    expect((await send('GET', `/exams/${quiz.id}/attempts?learnerId=learner-2`)).json().data).toEqual([]);
  });

  it('locks a paid final exam until the learner holds an entitlement', async () => {
    const exam = await create('/exams', {
      scope: 'topic',
      parentId: topicId,
      title: 'Final',
      questions: QUESTIONS,
      passingScore: 50,
    });
    expect(exam).toMatchObject({ scope: 'topic', chapterId: null, accessTier: 'paid' });

    const locked = await submit(exam.id, { q1: 'need' });
    expect(locked.statusCode).toBe(403);
    expect(locked.json()).toMatchObject({ code: 'locked', details: { examId: exam.id, topicId } });
    expect(db.tables.examAttempts).toHaveLength(0);

    await create('/entitlements', { learnerId: 'learner-1', topicId, source: 'stripe' });
    expect((await submit(exam.id, { q1: 'need' })).statusCode).toBe(201);
    // A failed final exam is not a quiz.
    expect(events.map((e) => e.type)).toContain('exam.failed');
    expect(events.map((e) => e.type)).not.toContain('quiz.failed');
  });

  it('stops accepting submissions after maxAttempts', async () => {
    const quiz = await create('/exams', {
      scope: 'chapter',
      parentId: chapterId,
      title: 'One shot',
      questions: QUESTIONS,
      passingScore: 100,
      maxAttempts: 1,
      accessTier: 'free',
    });
    expect((await submit(quiz.id, {})).statusCode).toBe(201);
    const second = await submit(quiz.id, {});
    expect(second.statusCode).toBe(409);
    expect(second.json()).toMatchObject({ code: 'max_attempts_reached', details: { maxAttempts: 1 } });
    expect((await submit(quiz.id, {}, 'learner-2')).statusCode).toBe(201);

    const patched = await send('PATCH', `/exams/${quiz.id}`, { maxAttempts: null, title: 'Retakes allowed' });
    expect(patched.json()).toMatchObject({ maxAttempts: null, title: 'Retakes allowed' });
    expect((await submit(quiz.id, {})).json()).toMatchObject({ number: 2 });
  });

  it('allows one exam per chapter and one final exam per topic', async () => {
    const base = { title: 'Quiz', questions: QUESTIONS, passingScore: 80 };
    await create('/exams', { ...base, scope: 'chapter', parentId: chapterId });
    await create('/exams', { ...base, scope: 'topic', parentId: topicId });
    for (const payload of [
      { ...base, scope: 'chapter', parentId: chapterId },
      { ...base, scope: 'topic', parentId: topicId },
    ]) {
      const res = await send('POST', '/exams', payload);
      expect(res.statusCode).toBe(409);
      expect(res.json().code).toBe('exam_exists');
    }
    expect((await send('GET', `/exams?topicId=${topicId}`)).json().data.map((e: any) => e.scope)).toEqual([
      'chapter',
      'topic',
    ]);
  });

  it('validates exams and submissions', async () => {
    const base = { scope: 'topic', parentId: topicId, title: 'Final', questions: QUESTIONS, passingScore: 80 };
    const bad = [
      { ...base, scope: 'course' },
      { ...base, parentId: undefined },
      { ...base, title: ' ' },
      { ...base, questions: [] },
      { ...base, passingScore: 101 },
      { ...base, maxAttempts: 0 },
      { ...base, accessTier: 'gold' },
    ];
    for (const payload of bad) {
      const res = await send('POST', '/exams', payload);
      expect(res.statusCode, JSON.stringify(payload)).toBe(400);
    }
    expect((await send('POST', '/exams', { ...base, parentId: 'missing' })).json().code).toBe('topic_not_found');
    expect((await send('POST', '/exams', { ...base, scope: 'chapter', parentId: 'missing' })).json().code).toBe(
      'chapter_not_found',
    );

    const exam = await create('/exams', { ...base, accessTier: 'free' });
    expect((await submit(exam.id, { q9: true })).json()).toMatchObject({ code: 'invalid_request' });
    expect((await submit(exam.id, { q2: 'no' })).statusCode).toBe(400);
    expect((await send('POST', `/exams/${exam.id}/attempts`, { answers: {} })).statusCode).toBe(400);
    expect((await submit('missing', {})).statusCode).toBe(404);
    expect((await send('GET', '/exams')).statusCode).toBe(400);
    expect((await app.inject({ method: 'GET', url: `/api/v1/exams/${exam.id}` })).statusCode).toBe(401);
  });

  it('drops exams and their attempts with the chapter or topic', async () => {
    const quiz = await create('/exams', {
      scope: 'chapter',
      parentId: chapterId,
      title: 'Quiz',
      questions: QUESTIONS,
      passingScore: 80,
      accessTier: 'free',
    });
    await submit(quiz.id, {});
    expect((await send('DELETE', `/chapters/${chapterId}`)).statusCode).toBe(204);
    expect((await send('GET', `/exams/${quiz.id}`)).statusCode).toBe(404);
    expect(db.tables.examAttempts).toHaveLength(0);

    const exam = await create('/exams', {
      scope: 'topic',
      parentId: topicId,
      title: 'Final',
      questions: QUESTIONS,
      passingScore: 80,
    });
    expect((await send('DELETE', `/exams/${exam.id}`)).statusCode).toBe(204);
    expect((await send('DELETE', `/exams/${exam.id}`)).statusCode).toBe(404);
  });
});
