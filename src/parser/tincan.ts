import { XMLParser } from 'fast-xml-parser';

/**
 * Parser for the Tin Can package descriptor (`tincan.xml`), the file
 * Articulate, Captivate, iSpring and other authoring tools put at the root of
 * an xAPI export. It lists the activities the content reports on; the ones
 * with a `<launch>` are the entry points.
 */

export class TincanParseError extends Error {
  constructor(
    message: string,
    public readonly code: 'malformed_xml' | 'no_activities' | 'invalid_activity' | 'no_launch',
  ) {
    super(message);
    this.name = 'TincanParseError';
  }
}

export interface TincanActivity {
  /** Activity id (IRI) the content uses as the statement object. */
  id: string;
  type: string | null;
  name: string | null;
  description: string | null;
  /** Package-relative (or absolute) launch URL, for launchable activities. */
  launch: string | null;
}

export interface ParsedTincanPackage {
  title: string;
  /** Every declared activity, in document order. */
  activities: TincanActivity[];
  /** The first activity with a `<launch>`; the package's entry point. */
  launchActivity: TincanActivity;
}

const xmlParser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: '@_',
  parseAttributeValue: false,
  parseTagValue: false,
  trimValues: true,
  removeNSPrefix: true,
  isArray: (name) => name === 'activity' || name === 'name' || name === 'description' || name === 'launch',
});

export function parseTincanXml(xml: string): ParsedTincanPackage {
  let doc: Record<string, unknown>;
  try {
    doc = xmlParser.parse(xml) as Record<string, unknown>;
  } catch (err) {
    throw new TincanParseError(`tincan.xml is not well-formed XML: ${(err as Error).message}`, 'malformed_xml');
  }

  const root = doc['tincan'];
  if (root === undefined) {
    throw new TincanParseError('tincan.xml has no <tincan> root element', 'malformed_xml');
  }

  const container = isRecord(root) ? root['activities'] : undefined;
  const elements = isRecord(container) && Array.isArray(container['activity']) ? container['activity'] : [];
  if (elements.length === 0) {
    throw new TincanParseError('tincan.xml declares no <activity> elements', 'no_activities');
  }

  const activities: TincanActivity[] = [];
  const seen = new Set<string>();
  for (const el of elements) {
    const id = isRecord(el) && typeof el['@_id'] === 'string' ? el['@_id'].trim() : '';
    if (!id) throw new TincanParseError('An <activity> is missing its id', 'invalid_activity');
    if (seen.has(id)) {
      throw new TincanParseError(`Activity id ${id} appears more than once`, 'invalid_activity');
    }
    seen.add(id);
    const record = el as Record<string, unknown>;
    activities.push({
      id,
      type: typeof record['@_type'] === 'string' ? record['@_type'].trim() || null : null,
      name: langText(record['name']),
      description: langText(record['description']),
      launch: langText(record['launch']),
    });
  }

  const launchActivity = activities.find((a) => a.launch !== null);
  if (!launchActivity) {
    throw new TincanParseError('tincan.xml has no activity with a <launch> URL', 'no_launch');
  }

  return { title: launchActivity.name ?? launchActivity.id, activities, launchActivity };
}

/** Text of the first non-empty variant of a lang-tagged element. */
function langText(value: unknown): string | null {
  if (!Array.isArray(value)) return null;
  for (const v of value) {
    const text = typeof v === 'string' ? v : isRecord(v) && typeof v['#text'] === 'string' ? v['#text'] : '';
    if (text.trim()) return text.trim();
  }
  return null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
