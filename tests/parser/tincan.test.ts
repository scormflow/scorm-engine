import { describe, expect, it } from 'vitest';

import { parseTincanXml, TincanParseError } from '../../src/parser/tincan.js';

const tincan = (activities: string) => `<?xml version="1.0" encoding="utf-8"?>
<tincan xmlns="http://projecttincan.com/tincan.xsd"><activities>${activities}</activities></tincan>`;

const COURSE = `<activity id="https://example.com/course/safety" type="http://adlnet.gov/expapi/activities/course">
  <name>Fire Safety</name>
  <description lang="en-US">Annual refresher</description>
  <launch lang="en-us">story.html</launch>
</activity>`;

function parseError(xml: string): TincanParseError {
  try {
    parseTincanXml(xml);
  } catch (err) {
    return err as TincanParseError;
  }
  throw new Error('expected parseTincanXml to throw');
}

describe('parseTincanXml', () => {
  it('reads the activities and picks the launchable one', () => {
    const parsed = parseTincanXml(
      tincan(`${COURSE}<activity id="https://example.com/course/safety/q1" type="http://adlnet.gov/expapi/activities/cmi.interaction">
        <name lang="und">Question 1</name></activity>`),
    );
    expect(parsed.title).toBe('Fire Safety');
    expect(parsed.launchActivity).toEqual({
      id: 'https://example.com/course/safety',
      type: 'http://adlnet.gov/expapi/activities/course',
      name: 'Fire Safety',
      description: 'Annual refresher',
      launch: 'story.html',
    });
    expect(parsed.activities.map((a) => a.name)).toEqual(['Fire Safety', 'Question 1']);
    expect(parsed.activities[1]?.launch).toBeNull();
  });

  it('takes the first non-empty language variant and falls back to the id for the title', () => {
    const parsed = parseTincanXml(
      tincan(`<activity id="urn:course:1"><name lang="fr"></name><launch lang="fr">fr/index.html</launch><launch lang="en">en/index.html</launch></activity>`),
    );
    expect(parsed.launchActivity.launch).toBe('fr/index.html');
    expect(parsed.title).toBe('urn:course:1');
  });

  it('rejects descriptors it cannot use', () => {
    expect(parseError('<not-xml').code).toBe('malformed_xml');
    expect(parseError('<manifest/>').code).toBe('malformed_xml');
    expect(parseError('<tincan/>').code).toBe('no_activities');
    expect(parseError(tincan('<activity type="x"><launch>a.html</launch></activity>')).code).toBe('invalid_activity');
    expect(parseError(tincan(`${COURSE}${COURSE}`)).message).toContain('appears more than once');
    expect(parseError(tincan('<activity id="urn:a"><name>A</name></activity>')).code).toBe('no_launch');
  });
});
