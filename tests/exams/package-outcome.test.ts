import { describe, expect, it } from 'vitest';

import { packageOutcome } from '../../src/exams/service.js';

const attempt = (overrides: Partial<Parameters<typeof packageOutcome>[0]>) => ({
  completionStatus: 'COMPLETED',
  successStatus: 'UNKNOWN',
  scoreRaw: null,
  scoreMin: null,
  scoreMax: null,
  scoreScaled: null,
  ...overrides,
});

describe('packageOutcome', () => {
  it("uses the package's own passed/failed whatever the score", () => {
    expect(packageOutcome(attempt({ successStatus: 'PASSED', scoreScaled: 0.4 }), 80)).toEqual({
      score: 40,
      passed: true,
    });
    expect(packageOutcome(attempt({ successStatus: 'FAILED', scoreScaled: 0.95 }), 80)).toEqual({
      score: 95,
      passed: false,
    });
    expect(packageOutcome(attempt({ successStatus: 'PASSED', completionStatus: 'INCOMPLETE' }), 80)).toEqual({
      score: null,
      passed: true,
    });
  });

  it('otherwise compares a completed attempt\'s score with the passing score', () => {
    expect(packageOutcome(attempt({ scoreRaw: 16, scoreMin: 0, scoreMax: 20 }), 80)).toEqual({
      score: 80,
      passed: true,
    });
    expect(packageOutcome(attempt({ scoreRaw: 79 }), 80)).toEqual({ score: 79, passed: false });
  });

  it('fails an unfinished or unscored attempt without a status', () => {
    expect(packageOutcome(attempt({ completionStatus: 'INCOMPLETE', scoreScaled: 1 }), 80)).toEqual({
      score: 100,
      passed: false,
    });
    expect(packageOutcome(attempt({}), 0)).toEqual({ score: null, passed: false });
  });
});
