import { describe, expect, it } from 'vitest';

import { topicProgress, type ProgressTree } from '../../src/topics/progress.js';

const TREE: ProgressTree = {
  id: 'topic',
  chapters: [
    {
      id: 'intro',
      lessons: [
        { id: 'l1', courseId: 'c1' },
        { id: 'l2', courseId: 'c2' },
      ],
    },
    { id: 'empty', lessons: [] },
    { id: 'drills', lessons: [{ id: 'l3', courseId: 'c1' }] },
  ],
  exams: [
    { id: 'quiz', chapterId: 'intro' },
    { id: 'final', chapterId: null },
  ],
};

const at = (day: number) => new Date(Date.UTC(2026, 10, day));
const done = (id: string, courseId: string, day: number) => ({ id, courseId, completedAt: at(day) });
const pass = (id: string, examId: string, score: number, day: number) => ({ id, examId, score, submittedAt: at(day) });

describe('topicProgress', () => {
  it('completes once every lesson, the chapter quiz and the final exam are done', () => {
    const attempts = [done('a1', 'c1', 3), done('a2', 'c2', 2), done('a3', 'c1', 1)];
    const passes = [pass('q1', 'quiz', 80, 4), pass('f1', 'final', 70, 6), pass('f2', 'final', 95, 7)];
    const progress = topicProgress(TREE, 'learner-1', attempts, passes);

    expect(progress).toMatchObject({
      completed: true,
      // The final exam's first pass is the last requirement met.
      completedAt: at(6).toISOString(),
      lessonsCompleted: 3,
      lessonsTotal: 3,
      finalExam: { examId: 'final', passed: true, score: 95, passedAt: at(6).toISOString() },
    });
    // A course shared by two lessons completes both, as of its first completion.
    expect(progress.chapters[0]!.lessons[0]!.completedAt).toBe(at(1).toISOString());
    expect(progress.chapters[2]!.lessons[0]).toMatchObject({ lessonId: 'l3', completed: true });
    expect(progress.chapters[0]).toMatchObject({ completed: true, completedAt: at(4).toISOString() });
    // An empty chapter is never completed but doesn't hold the topic back.
    expect(progress.chapters[1]).toMatchObject({ completed: false, completedAt: null, quiz: null });
  });

  it('holds the chapter and topic back until their exams are passed', () => {
    const attempts = [done('a1', 'c1', 1), done('a2', 'c2', 1)];
    const progress = topicProgress(TREE, 'learner-1', attempts, []);
    expect(progress.lessonsCompleted).toBe(3);
    expect(progress.chapters[0]).toMatchObject({ completed: false, quiz: { passed: false, score: null } });
    expect(progress.chapters[2]!.completed).toBe(true);
    expect(progress).toMatchObject({ completed: false, completedAt: null, finalExam: { passed: false } });

    const withoutFinal = { ...TREE, exams: [] };
    expect(topicProgress(withoutFinal, 'learner-1', attempts, []).completed).toBe(true);
  });

  it('passes an exam with no score when a package reported none', () => {
    const attempts = [done('a1', 'c1', 1), done('a2', 'c2', 1)];
    const unscored = [pass('q1', 'quiz', 80, 2), { ...pass('f1', 'final', 0, 3), score: null }];
    expect(topicProgress(TREE, 'learner-1', attempts, unscored).finalExam).toMatchObject({ passed: true, score: null });

    const passes = [...unscored, pass('f2', 'final', 60, 4)];
    expect(topicProgress(TREE, 'learner-1', attempts, passes).finalExam).toMatchObject({
      score: 60,
      passedAt: at(3).toISOString(),
    });
  });

  it('never completes a topic with nothing in it', () => {
    const empty = { id: 'topic', chapters: [{ id: 'empty', lessons: [] }], exams: [] };
    expect(topicProgress(empty, 'learner-1', [], [])).toMatchObject({ completed: false, lessonsTotal: 0 });
  });
});
