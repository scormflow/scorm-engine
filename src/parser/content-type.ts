import type { ZipInventoryEntry } from './zip.js';

/**
 * What kind of learning content an archive holds, judged by the descriptor
 * files at its root. Only `scorm` and `cmi5` can be imported today; the rest
 * are recognised so callers can say what was uploaded instead of reporting a
 * missing manifest.
 */
export type ContentType = 'scorm' | 'cmi5' | 'xapi' | 'h5p' | 'html' | 'unknown';

// Checked in order: SCORM exports sometimes also ship a tincan.xml or index.html.
const ROOT_DESCRIPTORS: Array<[string, ContentType]> = [
  ['imsmanifest.xml', 'scorm'],
  ['cmi5.xml', 'cmi5'],
  ['tincan.xml', 'xapi'],
  ['h5p.json', 'h5p'],
  ['index.html', 'html'],
  ['index.htm', 'html'],
];

export const CONTENT_TYPE_LABEL: Record<ContentType, string> = {
  scorm: 'SCORM',
  cmi5: 'cmi5',
  xapi: 'xAPI (Tin Can)',
  h5p: 'H5P',
  html: 'plain HTML',
  unknown: 'unknown package type',
};

export function detectContentType(entries: Array<Pick<ZipInventoryEntry, 'path' | 'unsafe'>>): ContentType {
  const paths = new Set(entries.filter((e) => !e.unsafe).map((e) => e.path.toLowerCase()));
  for (const [name, type] of ROOT_DESCRIPTORS) {
    if (paths.has(name)) return type;
  }
  return 'unknown';
}
