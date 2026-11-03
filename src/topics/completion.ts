import type { PrismaClient } from '../db/client.js';
import type { CertificateIssuer, TopicCompletion } from '../certificates/index.js';
import type { EventSink } from '../webhooks/events.js';
import { topicProgress, type TopicProgressView } from './progress.js';
import { TopicError } from './service.js';

/**
 * Notices when a learner finishes a lesson, a chapter or a whole topic.
 *
 * Tracking calls {@link TopicCompletionService.afterAttemptCompleted} when an
 * attempt first becomes completed and not failed, and the exam service calls
 * {@link TopicCompletionService.afterExamPassed} on every pass. Each works out
 * the learner's progress with and without that attempt, so only what it just
 * finished raises `lesson.completed`, `chapter.completed` or `topic.completed`
 * — and a finished topic gets its certificate.
 */

export interface TopicCompletionDeps {
  prisma: PrismaClient;
  events?: EventSink | undefined;
  /** Issues the topic certificate on completion; certificates are off when omitted. */
  certificates?: Pick<CertificateIssuer, 'issueForTopic'> | undefined;
  logger?: { error(obj: object, msg: string): void } | undefined;
}

/** What one completion was caused by; left out of the "before" picture. */
interface Trigger {
  attemptId?: string;
  examAttemptId?: string;
}

const MAX_LEARNER_ID = 255;

export function createTopicCompletionService(deps: TopicCompletionDeps) {
  const { prisma } = deps;

  async function load(tenantId: string, topicId: string, learnerId: string) {
    const topic = await prisma.topic.findFirst({
      where: { id: topicId, tenantId },
      select: {
        id: true,
        title: true,
        chapters: {
          orderBy: { position: 'asc' },
          select: { id: true, lessons: { orderBy: { position: 'asc' }, select: { id: true, courseId: true } } },
        },
        exams: { select: { id: true, chapterId: true } },
      },
    });
    if (!topic) throw new TopicError(404, 'topic_not_found', 'Topic not found');

    const courseIds = [...new Set(topic.chapters.flatMap((c) => c.lessons.map((l) => l.courseId)))];
    const learner = await prisma.learner.findUnique({
      where: { tenantId_externalId: { tenantId, externalId: learnerId } },
      select: { id: true },
    });
    const attempts =
      learner && courseIds.length > 0
        ? await prisma.attempt.findMany({
            where: {
              tenantId,
              learnerId: learner.id,
              courseId: { in: courseIds },
              completionStatus: 'COMPLETED',
              successStatus: { not: 'FAILED' },
            },
            select: { id: true, courseId: true, startedAt: true, lastCommitAt: true, finishedAt: true },
          })
        : [];
    const examAttempts =
      topic.exams.length > 0
        ? await prisma.examAttempt.findMany({
            where: { tenantId, learnerId, examId: { in: topic.exams.map((e) => e.id) }, passed: true },
            select: { id: true, examId: true, score: true, submittedAt: true },
          })
        : [];
    return {
      topic,
      attempts: attempts.map((a) => ({
        id: a.id,
        courseId: a.courseId,
        completedAt: a.finishedAt ?? a.lastCommitAt ?? a.startedAt,
      })),
      examAttempts,
    };
  }

  async function evaluate(tenantId: string, topicId: string, learnerId: string, trigger: Trigger): Promise<void> {
    const { topic, attempts, examAttempts } = await load(tenantId, topicId, learnerId);
    const after = topicProgress(topic, learnerId, attempts, examAttempts);
    const before = topicProgress(
      topic,
      learnerId,
      attempts.filter((a) => a.id !== trigger.attemptId),
      examAttempts.filter((a) => a.id !== trigger.examAttemptId),
    );

    for (const [i, chapter] of after.chapters.entries()) {
      const was = before.chapters[i]!;
      for (const [j, lesson] of chapter.lessons.entries()) {
        if (!lesson.completed || was.lessons[j]!.completed) continue;
        deps.events?.emit(tenantId, 'lesson.completed', {
          lessonId: lesson.lessonId,
          chapterId: chapter.chapterId,
          topicId,
          courseId: lesson.courseId,
          attemptId: trigger.attemptId ?? null,
          learnerId,
          completedAt: lesson.completedAt,
        });
      }
      if (chapter.completed && !was.completed) {
        deps.events?.emit(tenantId, 'chapter.completed', {
          chapterId: chapter.chapterId,
          topicId,
          learnerId,
          completedAt: chapter.completedAt,
        });
      }
    }

    if (!after.completed || before.completed) return;
    const completion = toCompletion(topic, after);
    deps.events?.emit(tenantId, 'topic.completed', {
      topicId,
      learnerId,
      score: completion.scorePercent,
      completedAt: after.completedAt,
    });
    await deps.certificates?.issueForTopic(tenantId, completion);
  }

  return {
    async progress(tenantId: string, topicId: string, learnerId: unknown): Promise<TopicProgressView> {
      const id = readLearnerId(learnerId);
      const { topic, attempts, examAttempts } = await load(tenantId, topicId, id);
      return topicProgress(topic, id, attempts, examAttempts);
    },

    /** What the learner's topic certificate is issued from; 409 until the topic is completed. */
    async completion(tenantId: string, topicId: string, learnerId: unknown): Promise<TopicCompletion> {
      const id = readLearnerId(learnerId);
      const { topic, attempts, examAttempts } = await load(tenantId, topicId, id);
      const progress = topicProgress(topic, id, attempts, examAttempts);
      if (!progress.completed) {
        throw new TopicError(409, 'topic_not_completed', 'The learner has not completed this topic');
      }
      return toCompletion(topic, progress);
    },

    /** Tracking's hook, for every topic with a lesson on the attempt's course. Never throws. */
    async afterAttemptCompleted(tenantId: string, attemptId: string): Promise<void> {
      try {
        const attempt = await prisma.attempt.findFirst({
          where: { id: attemptId, tenantId },
          select: { courseId: true, learner: { select: { externalId: true } } },
        });
        if (!attempt) return;
        const lessons = await prisma.lesson.findMany({
          where: { tenantId, courseId: attempt.courseId },
          select: { chapter: { select: { topicId: true } } },
        });
        for (const topicId of new Set(lessons.map((l) => l.chapter.topicId))) {
          await evaluate(tenantId, topicId, attempt.learner.externalId, { attemptId });
        }
      } catch (err) {
        deps.logger?.error({ err, tenantId, attemptId }, 'topic completion failed');
      }
    },

    /** The exam service's hook after a passing submission. Never throws. */
    async afterExamPassed(tenantId: string, topicId: string, learnerId: string, examAttemptId: string): Promise<void> {
      try {
        await evaluate(tenantId, topicId, learnerId, { examAttemptId });
      } catch (err) {
        deps.logger?.error({ err, tenantId, examAttemptId }, 'topic completion failed');
      }
    },
  };
}

export type TopicCompletionService = ReturnType<typeof createTopicCompletionService>;

function readLearnerId(value: unknown): string {
  const learnerId = typeof value === 'string' ? value.trim() : '';
  if (!learnerId || learnerId.length > MAX_LEARNER_ID) {
    throw new TopicError(400, 'invalid_request', `learnerId must be 1–${MAX_LEARNER_ID} characters`);
  }
  return learnerId;
}

function toCompletion(topic: { id: string; title: string }, progress: TopicProgressView): TopicCompletion {
  return {
    topicId: topic.id,
    topicTitle: topic.title,
    learnerId: progress.learnerId,
    scorePercent: progress.finalExam?.score ?? null,
    completedAt: new Date(progress.completedAt!),
  };
}
