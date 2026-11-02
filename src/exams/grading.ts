/**
 * Question bank validation and auto-grading for engine-native exams.
 *
 * Every question is all-or-nothing: a multiple-choice question needs exactly
 * the right set of options, and a short answer matches one of the accepted
 * answers ignoring case and extra whitespace. Unanswered questions score 0.
 */

export class QuestionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'QuestionError';
  }
}

export const QUESTION_TYPES = ['single_choice', 'multiple_choice', 'true_false', 'short_answer'] as const;

export type QuestionType = (typeof QUESTION_TYPES)[number];

export interface ChoiceOption {
  id: string;
  text: string;
}

interface QuestionBase {
  id: string;
  prompt: string;
  points: number;
}

export type Question =
  | (QuestionBase & { type: 'single_choice'; options: ChoiceOption[]; answer: string })
  | (QuestionBase & { type: 'multiple_choice'; options: ChoiceOption[]; answer: string[] })
  | (QuestionBase & { type: 'true_false'; answer: boolean })
  | (QuestionBase & { type: 'short_answer'; answer: string[] });

type WithoutAnswer<Q> = Q extends Question ? Omit<Q, 'answer'> : never;

/** A question as the learner sees it. */
export type QuestionPaper = WithoutAnswer<Question>;

/** Question id → the learner's answer; null or missing means unanswered. */
export type Answers = Record<string, string | string[] | boolean | null>;

export interface QuestionResult {
  questionId: string;
  correct: boolean;
  points: number;
  earned: number;
}

export interface Grade {
  /** Percentage of points earned, 0–100, rounded to two decimals. */
  score: number;
  results: QuestionResult[];
}

const MAX_QUESTIONS = 200;
const MAX_OPTIONS = 20;
const MAX_ID = 64;
const MAX_PROMPT = 2000;
const MAX_TEXT = 500;
const MAX_POINTS = 100;
const MAX_ACCEPTED = 20;

export function readQuestions(value: unknown): Question[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_QUESTIONS) {
    throw new QuestionError(`questions must be an array of 1–${MAX_QUESTIONS} questions`);
  }
  const seen = new Set<string>();
  return value.map((raw: unknown, index) => {
    const question = readQuestion(raw, `questions[${index}]`);
    if (seen.has(question.id)) throw new QuestionError(`questions[${index}].id "${question.id}" is used twice`);
    seen.add(question.id);
    return question;
  });
}

function readQuestion(raw: unknown, at: string): Question {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new QuestionError(`${at} must be an object`);
  const q = raw as Record<string, unknown>;
  const base: QuestionBase = {
    id: readId(q.id, `${at}.id`),
    prompt: readText(q.prompt, `${at}.prompt`, MAX_PROMPT),
    points: readPoints(q.points, `${at}.points`),
  };

  switch (q.type) {
    case 'single_choice': {
      const options = readOptions(q.options, `${at}.options`);
      if (typeof q.answer !== 'string' || !options.some((o) => o.id === q.answer)) {
        throw new QuestionError(`${at}.answer must be the id of one of its options`);
      }
      return { ...base, type: q.type, options, answer: q.answer };
    }
    case 'multiple_choice': {
      const options = readOptions(q.options, `${at}.options`);
      const answer = q.answer;
      if (
        !Array.isArray(answer) ||
        answer.length === 0 ||
        new Set(answer).size !== answer.length ||
        !answer.every((id) => options.some((o) => o.id === id))
      ) {
        throw new QuestionError(`${at}.answer must be a non-empty list of distinct option ids`);
      }
      return { ...base, type: q.type, options, answer: answer as string[] };
    }
    case 'true_false':
      if (typeof q.answer !== 'boolean') throw new QuestionError(`${at}.answer must be true or false`);
      return { ...base, type: q.type, answer: q.answer };
    case 'short_answer': {
      const answer = q.answer;
      if (
        !Array.isArray(answer) ||
        answer.length === 0 ||
        answer.length > MAX_ACCEPTED ||
        !answer.every((a) => typeof a === 'string' && normalize(a) !== '' && a.length <= MAX_TEXT)
      ) {
        throw new QuestionError(`${at}.answer must be a list of 1–${MAX_ACCEPTED} accepted answers`);
      }
      return { ...base, type: q.type, answer: answer as string[] };
    }
    default:
      throw new QuestionError(`${at}.type must be one of ${QUESTION_TYPES.join(', ')}`);
  }
}

function readOptions(value: unknown, at: string): ChoiceOption[] {
  if (!Array.isArray(value) || value.length < 2 || value.length > MAX_OPTIONS) {
    throw new QuestionError(`${at} must be a list of 2–${MAX_OPTIONS} options`);
  }
  const options = value.map((raw: unknown, index) => {
    const o = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
    return { id: readId(o.id, `${at}[${index}].id`), text: readText(o.text, `${at}[${index}].text`, MAX_TEXT) };
  });
  if (new Set(options.map((o) => o.id)).size !== options.length) {
    throw new QuestionError(`${at} has duplicate ids`);
  }
  return options;
}

function readId(value: unknown, at: string): string {
  if (typeof value !== 'string' || value === '' || value.length > MAX_ID) {
    throw new QuestionError(`${at} must be 1–${MAX_ID} characters`);
  }
  return value;
}

function readText(value: unknown, at: string, max: number): string {
  const text = typeof value === 'string' ? value.trim() : '';
  if (!text || text.length > max) throw new QuestionError(`${at} must be 1–${max} characters`);
  return text;
}

function readPoints(value: unknown, at: string): number {
  if (value === undefined) return 1;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > MAX_POINTS) {
    throw new QuestionError(`${at} must be an integer from 1 to ${MAX_POINTS}`);
  }
  return value;
}

/** Check a submission's shape against the questions it answers. */
export function readAnswers(questions: Question[], value: unknown): Answers {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new QuestionError('answers must be an object keyed by question id');
  }
  const answers: Answers = {};
  for (const [id, answer] of Object.entries(value)) {
    const question = questions.find((q) => q.id === id);
    if (!question) throw new QuestionError(`answers.${id} does not match a question`);
    if (answer === null) {
      answers[id] = null;
      continue;
    }
    const valid =
      question.type === 'single_choice'
        ? typeof answer === 'string' && question.options.some((o) => o.id === answer)
        : question.type === 'multiple_choice'
          ? Array.isArray(answer) && answer.every((a) => question.options.some((o) => o.id === a))
          : question.type === 'true_false'
            ? typeof answer === 'boolean'
            : typeof answer === 'string' && answer.length <= MAX_TEXT;
    if (!valid) throw new QuestionError(`answers.${id} is not a valid answer for a ${question.type} question`);
    answers[id] = answer as string | string[] | boolean;
  }
  return answers;
}

export function grade(questions: Question[], answers: Answers): Grade {
  const results = questions.map((question) => {
    const correct = isCorrect(question, answers[question.id] ?? null);
    return { questionId: question.id, correct, points: question.points, earned: correct ? question.points : 0 };
  });
  const total = results.reduce((sum, r) => sum + r.points, 0);
  const earned = results.reduce((sum, r) => sum + r.earned, 0);
  return { score: Math.round((earned / total) * 10_000) / 100, results };
}

function isCorrect(question: Question, answer: Answers[string]): boolean {
  if (answer === null) return false;
  switch (question.type) {
    case 'single_choice':
    case 'true_false':
      return answer === question.answer;
    case 'multiple_choice': {
      const chosen = new Set(answer as string[]);
      return chosen.size === question.answer.length && question.answer.every((id) => chosen.has(id));
    }
    case 'short_answer':
      return question.answer.some((accepted) => normalize(accepted) === normalize(answer as string));
  }
}

export function withoutAnswers(question: Question): QuestionPaper {
  const { answer: _answer, ...paper } = question;
  return paper;
}

function normalize(text: string): string {
  return text.normalize('NFKC').trim().replace(/\s+/g, ' ').toLowerCase();
}
