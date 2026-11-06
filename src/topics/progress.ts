/**
 * A learner's progress through a topic, worked out from what the engine
 * already records rather than stored separately:
 *
 *  - a lesson is completed once any attempt on its course is completed and
 *    has not failed (the same rule certificates use), so a course shared by
 *    several lessons completes all of them;
 *  - a chapter is completed once all its lessons are, and its quiz, if it has
 *    one, is passed;
 *  - the topic is completed once every chapter with content is, and its final
 *    exam, if it has one, is passed.
 *
 * A chapter with neither lessons nor a quiz is never completed and doesn't
 * hold the topic back; a topic with nothing to do is never completed.
 */

export interface ProgressTree {
  id: string;
  chapters: Array<{ id: string; lessons: Array<{ id: string; courseId: string }> }>;
  exams: Array<{ id: string; chapterId: string | null }>;
}

/** A completed, not-failed attempt. */
export interface CompletedAttempt {
  id: string;
  courseId: string;
  completedAt: Date;
}

/** A passing exam submission. */
export interface PassedExamAttempt {
  id: string;
  examId: string;
  /** Null when a SCORM package exam passed without reporting a score. */
  score: number | null;
  submittedAt: Date;
}

export interface ExamProgressView {
  examId: string;
  passed: boolean;
  /** Best passing score, 0–100; null until passed, or if no pass reported a score. */
  score: number | null;
  /** When the exam was first passed. */
  passedAt: string | null;
}

export interface LessonProgressView {
  lessonId: string;
  courseId: string;
  completed: boolean;
  completedAt: string | null;
}

export interface ChapterProgressView {
  chapterId: string;
  completed: boolean;
  completedAt: string | null;
  quiz: ExamProgressView | null;
  lessons: LessonProgressView[];
}

export interface TopicProgressView {
  topicId: string;
  learnerId: string;
  completed: boolean;
  /** When the last requirement was met. */
  completedAt: string | null;
  lessonsCompleted: number;
  lessonsTotal: number;
  finalExam: ExamProgressView | null;
  chapters: ChapterProgressView[];
}

export function topicProgress(
  tree: ProgressTree,
  learnerId: string,
  attempts: readonly CompletedAttempt[],
  examAttempts: readonly PassedExamAttempt[],
): TopicProgressView {
  const courseDone = new Map<string, Date>();
  for (const a of attempts) {
    const seen = courseDone.get(a.courseId);
    if (!seen || a.completedAt < seen) courseDone.set(a.courseId, a.completedAt);
  }
  const examProgress = (examId: string): ExamProgressView => {
    const passes = examAttempts.filter((a) => a.examId === examId);
    if (passes.length === 0) return { examId, passed: false, score: null, passedAt: null };
    const scores = passes.flatMap((a) => (a.score === null ? [] : [a.score]));
    return {
      examId,
      passed: true,
      score: scores.length > 0 ? Math.max(...scores) : null,
      passedAt: earliest(passes.map((a) => a.submittedAt))!.toISOString(),
    };
  };
  const examFor = (chapterId: string | null) => tree.exams.find((e) => e.chapterId === chapterId);

  const chapters = tree.chapters.map((chapter): ChapterProgressView => {
    const lessons = chapter.lessons.map((lesson): LessonProgressView => {
      const at = courseDone.get(lesson.courseId);
      return { lessonId: lesson.id, courseId: lesson.courseId, completed: Boolean(at), completedAt: iso(at) };
    });
    const quizExam = examFor(chapter.id);
    const quiz = quizExam ? examProgress(quizExam.id) : null;
    const steps = [...lessons.map((l) => l.completedAt), ...(quiz ? [quiz.passedAt] : [])];
    const completed = steps.length > 0 && steps.every((s) => s !== null);
    return { chapterId: chapter.id, completed, completedAt: completed ? latest(steps) : null, quiz, lessons };
  });

  const finalExamRow = examFor(null);
  const finalExam = finalExamRow ? examProgress(finalExamRow.id) : null;
  const required = chapters.filter((c) => c.lessons.length > 0 || c.quiz !== null);
  const steps = [...required.map((c) => c.completedAt), ...(finalExam ? [finalExam.passedAt] : [])];
  const completed = steps.length > 0 && steps.every((s) => s !== null);
  const lessons = chapters.flatMap((c) => c.lessons);

  return {
    topicId: tree.id,
    learnerId,
    completed,
    completedAt: completed ? latest(steps) : null,
    lessonsCompleted: lessons.filter((l) => l.completed).length,
    lessonsTotal: lessons.length,
    finalExam,
    chapters,
  };
}

function iso(date: Date | undefined): string | null {
  return date ? date.toISOString() : null;
}

function earliest(dates: Date[]): Date | undefined {
  return dates.reduce<Date | undefined>((min, d) => (!min || d < min ? d : min), undefined);
}

/** The latest of ISO timestamps, which sort as strings. */
function latest(steps: Array<string | null>): string {
  return (steps as string[]).reduce((max, s) => (s > max ? s : max));
}
