import { describe, expect, it } from 'vitest';

import { placeAt, slugify } from '../../src/topics/service.js';

describe('slugify', () => {
  it('folds accents and punctuation into single dashes', () => {
    expect(slugify('  Fire Safety 101  ')).toBe('fire-safety-101');
    expect(slugify('Sécurité & Santé — Niveau 2')).toBe('securite-sante-niveau-2');
    expect(slugify('日本語')).toBe('');
  });

  it('caps the length without leaving a trailing dash', () => {
    const slug = slugify(`${'a'.repeat(79)} b`);
    expect(slug).toBe('a'.repeat(79));
  });
});

describe('placeAt', () => {
  it('moves an existing id, clamps past-the-end positions and appends by default', () => {
    expect(placeAt(['a', 'b', 'c'], 'c', 0)).toEqual(['c', 'a', 'b']);
    expect(placeAt(['a', 'b', 'c'], 'a', 1)).toEqual(['b', 'a', 'c']);
    expect(placeAt(['a', 'b', 'c'], 'a', 99)).toEqual(['b', 'c', 'a']);
    expect(placeAt(['a', 'b'], 'new', undefined)).toEqual(['a', 'b', 'new']);
  });
});
