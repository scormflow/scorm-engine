import { describe, expect, it } from 'vitest';

import { grade, QuestionError, readAnswers, readQuestions, withoutAnswers } from '../../src/exams/grading.js';

const options = [
  { id: 'a', text: 'Alpha' },
  { id: 'b', text: 'Beta' },
  { id: 'c', text: 'Gamma' },
];

const questions = readQuestions([
  { id: 'q1', type: 'single_choice', prompt: 'Pick b', options, answer: 'b' },
  { id: 'q2', type: 'multiple_choice', prompt: 'Pick a and c', options, answer: ['a', 'c'], points: 2 },
  { id: 'q3', type: 'true_false', prompt: 'True?', answer: false },
  { id: 'q4', type: 'short_answer', prompt: 'Capital of France', answer: ['Paris', 'Paris, France'] },
]);

describe('grade', () => {
  it('scores all-or-nothing per question, weighted by points', () => {
    const all = grade(questions, { q1: 'b', q2: ['c', 'a'], q3: false, q4: 'paris' });
    expect(all.score).toBe(100);

    const partial = grade(questions, { q1: 'b', q2: ['a'], q3: true, q4: '  PARIS,   france ' });
    expect(partial.results.map((r) => [r.questionId, r.correct, r.earned])).toEqual([
      ['q1', true, 1],
      ['q2', false, 0],
      ['q3', false, 0],
      ['q4', true, 1],
    ]);
    expect(partial.score).toBe(40);
  });

  it('counts unanswered questions as wrong and rounds to two decimals', () => {
    const three = readQuestions([
      { id: 'x', type: 'true_false', prompt: 'x', answer: true },
      { id: 'y', type: 'true_false', prompt: 'y', answer: true },
      { id: 'z', type: 'true_false', prompt: 'z', answer: true },
    ]);
    expect(grade(three, { x: true, y: null }).score).toBe(33.33);
    expect(grade(three, {}).score).toBe(0);
  });

  it('rejects a multiple-choice answer with an extra option', () => {
    expect(grade(questions, { q2: ['a', 'b', 'c'] }).results[1]!.correct).toBe(false);
  });
});

describe('readQuestions', () => {
  it('defaults points to 1 and strips answers for the learner', () => {
    expect(questions[0]!.points).toBe(1);
    expect(withoutAnswers(questions[1]!)).toEqual({
      id: 'q2',
      type: 'multiple_choice',
      prompt: 'Pick a and c',
      options,
      points: 2,
    });
  });

  it('rejects malformed questions', () => {
    const bad: unknown[] = [
      [],
      [{ id: 'q', type: 'essay', prompt: 'p', answer: 'x' }],
      [{ id: 'q', type: 'single_choice', prompt: 'p', options, answer: 'd' }],
      [{ id: 'q', type: 'single_choice', prompt: 'p', options: [options[0]], answer: 'a' }],
      [{ id: 'q', type: 'multiple_choice', prompt: 'p', options, answer: [] }],
      [{ id: 'q', type: 'true_false', prompt: 'p', answer: 'true' }],
      [{ id: 'q', type: 'short_answer', prompt: 'p', answer: ['  '] }],
      [{ id: 'q', type: 'true_false', prompt: '', answer: true }],
      [{ id: 'q', type: 'true_false', prompt: 'p', answer: true, points: 0 }],
      [
        { id: 'q', type: 'true_false', prompt: 'p', answer: true },
        { id: 'q', type: 'true_false', prompt: 'p', answer: false },
      ],
    ];
    for (const value of bad) {
      expect(() => readQuestions(value), JSON.stringify(value)).toThrow(QuestionError);
    }
  });
});

describe('readAnswers', () => {
  it('rejects answers to unknown questions or of the wrong type', () => {
    expect(() => readAnswers(questions, { q9: 'a' })).toThrow(/does not match a question/);
    expect(() => readAnswers(questions, { q1: 'd' })).toThrow(QuestionError);
    expect(() => readAnswers(questions, { q2: 'a' })).toThrow(QuestionError);
    expect(() => readAnswers(questions, { q3: 'false' })).toThrow(QuestionError);
    expect(() => readAnswers(questions, [])).toThrow(QuestionError);
    expect(readAnswers(questions, { q1: null, q3: true })).toEqual({ q1: null, q3: true });
  });
});
