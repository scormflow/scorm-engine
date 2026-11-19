import type { AccessTier, Exam, ExamAttempt, Prisma, PrismaClient } from '@prisma/client';

import { scorePercent, type AttemptOutcome } from '../certificates/index.js';
import { createEntitlementService } from '../entitlements/index.js';
import type { TopicCompletionService } from '../topics/index.js';
import type { EventSink } from '../webhooks/events.js';
import {
  grade,
  QuestionError,
  readAnswers,
  readQuestions,
  withoutAnswers,
  type Question,
  type QuestionPaper,
  type QuestionResult,
} from './grading.js';

/**
 * Chapter quizzes and topic final exams. Most are graded by the engine
 * itself; one with a `courseId` is a SCORM package instead, and every
 * finished attempt on that course is recorded as an exam attempt with the
 * score and pass/fail the package reported.
 */

export class ExamError extends Error {
  constructor(
    public readonly status: 400 | 403 | 404 | 409,
    public readonly code: string,
    message: string,
    public readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'ExamError';
  }
}

export interface ExamDeps {
  prisma: PrismaClient;
  events?: EventSink | undefined;
  /** Told about every pass, to finish chapters and topics. Must not throw. */
  completions?: Pick<TopicCompletionService, 'afterExamPassed'> | undefined;
  logger?: { error(obj: object, msg: string): void } | undefined;
}

export type ExamScope = 'chapter' | 'topic';

export interface ExamView {
  id: string;
  scope: ExamScope;
  topicId: string;
  chapterId: string | null;
  /** The SCORM package the exam is delivered as; null for a native exam. */
  courseId: string | null;
  title: string;
  /** Without the correct answers unless the caller asked for them; empty for a package exam. */
  questions: Array<Question | QuestionPaper>;
  passingScore: number;
  maxAttempts: number | null;
  timeLimitMinutes: number | null;
  accessTier: 'free' | 'paid';
  createdAt: string;
  updatedAt: string;
}

export interface ExamAttemptView {
  id: string;
  examId: string;
  learnerId: string;
  number: number;
  /** The SCORM attempt a package exam was taken in. */
  attemptId: string | null;
  score: number | null;
  passed: boolean;
  results: QuestionResult[];
  submittedAt: string;
}

type Body = Record<string, unknown> | null | undefined;

type PackageAttempt = Pick<
  AttemptOutcome,
  'completionStatus' | 'successStatus' | 'scoreRaw' | 'scoreMin' | 'scoreMax' | 'scoreScaled'
>;

const MAX_TITLE = 200;
const MAX_LEARNER_ID = 255;

export function createExamService(deps: ExamDeps) {
  const { prisma } = deps;
  const entitlements = createEntitlementService({ prisma });

  async function loadExam(tenantId: string, id: string): Promise<Exam> {
    const exam = await prisma.exam.findFirst({ where: { id, tenantId } });
    if (!exam) throw new ExamError(404, 'exam_not_found', 'Exam not found');
    return exam;
  }

  /** The exam's topic and chapter, or a 409 when that parent already has one. */
  async function resolveParent(
    tenantId: string,
    scope: ExamScope,
    parentId: string,
  ): Promise<{ topicId: string; chapterId: string | null }> {
    if (scope === 'chapter') {
      const chapter = await prisma.chapter.findFirst({
        where: { id: parentId, tenantId },
        select: { id: true, topicId: true },
      });
      if (!chapter) throw new ExamError(404, 'chapter_not_found', 'Chapter not found');
      if (await prisma.exam.findFirst({ where: { chapterId: chapter.id }, select: { id: true } })) {
        throw new ExamError(409, 'exam_exists', 'This chapter already has a quiz');
      }
      return { topicId: chapter.topicId, chapterId: chapter.id };
    }
    const topic = await prisma.topic.findFirst({ where: { id: parentId, tenantId }, select: { id: true } });
    if (!topic) throw new ExamError(404, 'topic_not_found', 'Topic not found');
    if (await prisma.exam.findFirst({ where: { topicId: topic.id, chapterId: null }, select: { id: true } })) {
      throw new ExamError(409, 'exam_exists', 'This topic already has a final exam');
    }
    return { topicId: topic.id, chapterId: null };
  }

  /** A course in the tenant that no other exam is delivered as. */
  async function checkCourse(tenantId: string, courseId: string): Promise<void> {
    if (!(await prisma.course.findFirst({ where: { id: courseId, tenantId }, select: { id: true } }))) {
      throw new ExamError(404, 'course_not_found', 'Course not found');
    }
    if (await prisma.exam.findFirst({ where: { courseId }, select: { id: true } })) {
      throw new ExamError(409, 'exam_exists', 'This course is already delivered as an exam');
    }
  }

  async function requireUnlocked(exam: Exam, learnerId: string): Promise<void> {
    if (exam.accessTier === 'PAID' && !(await entitlements.activeGrant(exam.tenantId, learnerId, exam.topicId))) {
      throw new ExamError(403, 'locked', 'This exam needs an active entitlement for its topic', {
        examId: exam.id,
        topicId: exam.topicId,
      });
    }
  }

  function attemptLimitError(exam: Exam): ExamError {
    return new ExamError(409, 'max_attempts_reached', `This exam allows ${exam.maxAttempts} attempt(s)`, {
      examId: exam.id,
      maxAttempts: exam.maxAttempts,
    });
  }

  /**
   * Store a graded attempt, announce it and, on a pass, tell topic completion.
   * Package exams check the attempt limit at launch instead, so their attempts
   * are always recorded.
   */
  async function record(
    exam: Exam,
    learnerId: string,
    outcome: {
      attemptId: string | null;
      answers: Prisma.InputJsonValue;
      results: QuestionResult[];
      score: number | null;
      passed: boolean;
    },
  ): Promise<ExamAttemptView> {
    const attempt = await prisma.$transaction(async (tx) => {
      const previous = await tx.examAttempt.count({ where: { examId: exam.id, learnerId } });
      if (!exam.courseId && exam.maxAttempts !== null && previous >= exam.maxAttempts) {
        throw attemptLimitError(exam);
      }
      return tx.examAttempt.create({
        data: {
          tenantId: exam.tenantId,
          examId: exam.id,
          learnerId,
          number: previous + 1,
          attemptId: outcome.attemptId,
          answers: outcome.answers,
          results: outcome.results as unknown as Prisma.InputJsonValue,
          score: outcome.score,
          passed: outcome.passed,
        },
      });
    });

    const view = toAttemptView(attempt);
    const data = {
      examAttemptId: view.id,
      examId: exam.id,
      scope: exam.chapterId ? 'chapter' : 'topic',
      topicId: exam.topicId,
      chapterId: exam.chapterId,
      attemptId: outcome.attemptId,
      learnerId,
      number: view.number,
      score: outcome.score,
      passingScore: exam.passingScore,
      passed: outcome.passed,
      submittedAt: view.submittedAt,
    };
    deps.events?.emit(exam.tenantId, outcome.passed ? 'exam.passed' : 'exam.failed', data);
    if (!outcome.passed && exam.chapterId) deps.events?.emit(exam.tenantId, 'quiz.failed', data);
    if (outcome.passed) await deps.completions?.afterExamPassed(exam.tenantId, exam.topicId, learnerId, view.id);
    return view;
  }

  return {
    async create(tenantId: string, body: Body): Promise<ExamView> {
      const scope = readScope(body?.scope);
      const parentId = readRequired(body?.parentId, 'parentId');
      const title = readTitle(body?.title);
      const courseId = body?.courseId === undefined ? null : readRequired(body.courseId, 'courseId');
      if (courseId && body?.questions !== undefined) {
        throw new ExamError(400, 'invalid_request', 'questions must be omitted when the exam is a SCORM package');
      }
      const questions = courseId ? [] : asInvalidRequest(() => readQuestions(body?.questions));
      const passingScore = readPassingScore(body?.passingScore);
      const maxAttempts = readOptionalCount(body?.maxAttempts, 'maxAttempts');
      const timeLimitMinutes = readOptionalCount(body?.timeLimitMinutes, 'timeLimitMinutes');
      const accessTier = body?.accessTier === undefined ? 'PAID' : readTier(body.accessTier);
      const parent = await resolveParent(tenantId, scope, parentId);
      if (courseId) await checkCourse(tenantId, courseId);

      const exam = await prisma.exam.create({
        data: {
          tenantId,
          ...parent,
          courseId,
          title,
          questions: questions as unknown as Prisma.InputJsonValue,
          passingScore,
          maxAttempts,
          timeLimitMinutes,
          accessTier,
        },
      });
      return toView(exam, true);
    },

    async list(tenantId: string, topicId: string | undefined): Promise<{ data: ExamView[] }> {
      const exams = await prisma.exam.findMany({
        where: { tenantId, topicId: readRequired(topicId, 'topicId') },
        orderBy: { createdAt: 'asc' },
      });
      return { data: exams.map((exam) => toView(exam, false)) };
    },

    async get(tenantId: string, id: string, includeAnswers: boolean): Promise<ExamView> {
      return toView(await loadExam(tenantId, id), includeAnswers);
    },

    async update(tenantId: string, id: string, body: Body): Promise<ExamView> {
      const exam = await loadExam(tenantId, id);
      const data: Prisma.ExamUpdateInput = {};
      if (body?.title !== undefined) data.title = readTitle(body.title);
      if (body?.questions !== undefined) {
        if (exam.courseId) {
          throw new ExamError(400, 'invalid_request', 'A SCORM package exam has no questions to edit');
        }
        data.questions = asInvalidRequest(() => readQuestions(body.questions)) as unknown as Prisma.InputJsonValue;
      }
      if (body?.passingScore !== undefined) data.passingScore = readPassingScore(body.passingScore);
      if (body?.maxAttempts !== undefined) data.maxAttempts = readOptionalCount(body.maxAttempts, 'maxAttempts');
      if (body?.timeLimitMinutes !== undefined) {
        data.timeLimitMinutes = readOptionalCount(body.timeLimitMinutes, 'timeLimitMinutes');
      }
      if (body?.accessTier !== undefined) data.accessTier = readTier(body.accessTier);
      return toView(await prisma.exam.update({ where: { id: exam.id }, data }), true);
    },

    async remove(tenantId: string, id: string): Promise<void> {
      const exam = await loadExam(tenantId, id);
      await prisma.exam.delete({ where: { id: exam.id } });
    },

    async submit(tenantId: string, id: string, body: Body): Promise<ExamAttemptView> {
      const learnerId = readLearnerId(body?.learnerId);
      const exam = await loadExam(tenantId, id);
      if (exam.courseId) {
        throw new ExamError(409, 'package_exam', 'This exam is taken by launching its SCORM package', {
          examId: exam.id,
          courseId: exam.courseId,
        });
      }
      const questions = exam.questions as unknown as Question[];
      const answers = asInvalidRequest(() => readAnswers(questions, body?.answers));
      await requireUnlocked(exam, learnerId);

      const { score, results } = grade(questions, answers);
      return record(exam, learnerId, {
        attemptId: null,
        answers: answers as Prisma.InputJsonValue,
        results,
        score,
        passed: score >= exam.passingScore,
      });
    },

    /**
     * Before a learner launches a course: when it is a package exam, refuse a
     * paid one without an entitlement, or a learner out of attempts.
     */
    async checkLaunch(tenantId: string, courseId: string, learnerId: string): Promise<void> {
      const exam = await prisma.exam.findFirst({ where: { tenantId, courseId } });
      if (!exam) return;
      await requireUnlocked(exam, learnerId);
      if (exam.maxAttempts !== null) {
        const previous = await prisma.examAttempt.count({ where: { examId: exam.id, learnerId } });
        if (previous >= exam.maxAttempts) throw attemptLimitError(exam);
      }
    },

    /** Tracking's hook when an attempt finishes (not suspends). Never throws. */
    async afterAttemptFinished(tenantId: string, attemptId: string): Promise<void> {
      try {
        const attempt = await prisma.attempt.findFirst({
          where: { id: attemptId, tenantId },
          select: {
            courseId: true,
            completionStatus: true,
            successStatus: true,
            scoreRaw: true,
            scoreMin: true,
            scoreMax: true,
            scoreScaled: true,
            learner: { select: { externalId: true } },
          },
        });
        if (!attempt) return;
        const exam = await prisma.exam.findFirst({ where: { tenantId, courseId: attempt.courseId } });
        if (!exam) return;
        await record(exam, attempt.learner.externalId, {
          attemptId,
          answers: {},
          results: [],
          ...packageOutcome(attempt, exam.passingScore),
        });
      } catch (err) {
        deps.logger?.error({ err, tenantId, attemptId }, 'package exam grading failed');
      }
    },

    async listAttempts(
      tenantId: string,
      id: string,
      learnerId: string | undefined,
    ): Promise<{ data: ExamAttemptView[] }> {
      const exam = await loadExam(tenantId, id);
      const attempts = await prisma.examAttempt.findMany({
        where: { examId: exam.id, ...(learnerId ? { learnerId } : {}) },
        orderBy: { submittedAt: 'desc' },
        take: 100,
      });
      return { data: attempts.map(toAttemptView) };
    },
  };
}

export type ExamService = ReturnType<typeof createExamService>;

function asInvalidRequest<T>(read: () => T): T {
  try {
    return read();
  } catch (err) {
    if (err instanceof QuestionError) throw new ExamError(400, 'invalid_request', err.message);
    throw err;
  }
}

/**
 * A package's own passed/failed wins. Without one, a completed attempt passes
 * when its score reaches the exam's passing score; anything else fails.
 */
export function packageOutcome(
  attempt: PackageAttempt,
  passingScore: number,
): { score: number | null; passed: boolean } {
  const score = scorePercent(attempt);
  if (attempt.successStatus === 'PASSED') return { score, passed: true };
  if (attempt.successStatus === 'FAILED') return { score, passed: false };
  return { score, passed: attempt.completionStatus === 'COMPLETED' && score !== null && score >= passingScore };
}

function readScope(value: unknown): ExamScope {
  if (value === 'chapter' || value === 'topic') return value;
  throw new ExamError(400, 'invalid_request', 'scope must be "chapter" or "topic"');
}

function readRequired(value: unknown, field: string): string {
  if (typeof value !== 'string' || value === '') {
    throw new ExamError(400, 'invalid_request', `${field} is required`);
  }
  return value;
}

function readTitle(value: unknown): string {
  const title = typeof value === 'string' ? value.trim() : '';
  if (!title || title.length > MAX_TITLE) {
    throw new ExamError(400, 'invalid_request', `title must be 1–${MAX_TITLE} characters`);
  }
  return title;
}

function readLearnerId(value: unknown): string {
  const learnerId = typeof value === 'string' ? value.trim() : '';
  if (!learnerId || learnerId.length > MAX_LEARNER_ID) {
    throw new ExamError(400, 'invalid_request', `learnerId must be 1–${MAX_LEARNER_ID} characters`);
  }
  return learnerId;
}

function readPassingScore(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 100) {
    throw new ExamError(400, 'invalid_request', 'passingScore must be a number from 0 to 100');
  }
  return value;
}

function readOptionalCount(value: unknown, field: string): number | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) {
    throw new ExamError(400, 'invalid_request', `${field} must be a positive integer or null`);
  }
  return value;
}

function readTier(value: unknown): AccessTier {
  if (value === 'free') return 'FREE';
  if (value === 'paid') return 'PAID';
  throw new ExamError(400, 'invalid_request', 'accessTier must be "free" or "paid"');
}

function toView(exam: Exam, includeAnswers: boolean): ExamView {
  const questions = exam.questions as unknown as Question[];
  return {
    id: exam.id,
    scope: exam.chapterId ? 'chapter' : 'topic',
    topicId: exam.topicId,
    chapterId: exam.chapterId,
    courseId: exam.courseId,
    title: exam.title,
    questions: includeAnswers ? questions : questions.map(withoutAnswers),
    passingScore: exam.passingScore,
    maxAttempts: exam.maxAttempts,
    timeLimitMinutes: exam.timeLimitMinutes,
    accessTier: exam.accessTier === 'FREE' ? 'free' : 'paid',
    createdAt: exam.createdAt.toISOString(),
    updatedAt: exam.updatedAt.toISOString(),
  };
}

function toAttemptView(attempt: ExamAttempt): ExamAttemptView {
  return {
    id: attempt.id,
    examId: attempt.examId,
    learnerId: attempt.learnerId,
    number: attempt.number,
    attemptId: attempt.attemptId,
    score: attempt.score,
    passed: attempt.passed,
    results: attempt.results as unknown as QuestionResult[],
    submittedAt: attempt.submittedAt.toISOString(),
  };
}
