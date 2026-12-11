import { describe, expect, it } from 'vitest';

import { detectContentType } from '../../src/parser/content-type.js';

const entries = (...paths: string[]) => paths.map((path) => ({ path, unsafe: false }));

describe('detectContentType', () => {
  it('recognises each content type by its root descriptor', () => {
    expect(detectContentType(entries('imsmanifest.xml', 'index.html'))).toBe('scorm');
    expect(detectContentType(entries('cmi5.xml', 'au/index.html'))).toBe('cmi5');
    expect(detectContentType(entries('tincan.xml', 'story.html'))).toBe('xapi');
    expect(detectContentType(entries('h5p.json', 'content/content.json'))).toBe('h5p');
    expect(detectContentType(entries('index.htm', 'style.css'))).toBe('html');
    expect(detectContentType(entries('notes.txt', 'video.mp4'))).toBe('unknown');
    expect(detectContentType([])).toBe('unknown');
  });

  it('prefers SCORM when an export also ships tincan.xml and index.html', () => {
    expect(detectContentType(entries('index.html', 'tincan.xml', 'imsmanifest.xml'))).toBe('scorm');
    expect(detectContentType(entries('index.html', 'tincan.xml'))).toBe('xapi');
  });

  it('matches descriptor names case-insensitively, at the root only', () => {
    expect(detectContentType(entries('IMSManifest.XML'))).toBe('scorm');
    expect(detectContentType(entries('course/imsmanifest.xml', 'course/index.html'))).toBe('unknown');
  });

  it('ignores unsafe entries', () => {
    expect(detectContentType([{ path: 'h5p.json', unsafe: true }])).toBe('unknown');
  });
});
