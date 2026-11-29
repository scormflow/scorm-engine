import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import AdmZip from 'adm-zip';

import { buildApp } from '../../src/http/app.js';
import { createTestEnv } from '../helpers/test-env.js';
import { MemoryStorage } from '../helpers/memory-storage.js';
import { createMockLrs, type MockLrs } from '../helpers/mock-lrs.js';
import { multipart } from '../helpers/cmi5-fixture.js';

const BASE = '/api/v1/tincan';
const COURSE_IRI = 'https://example.com/course/safety';

const tincanXml = (launch = 'story.html') => `<?xml version="1.0" encoding="utf-8"?>
<tincan xmlns="http://projecttincan.com/tincan.xsd"><activities>
  <activity id="${COURSE_IRI}" type="http://adlnet.gov/expapi/activities/course">
    <name>Fire Safety</name>
    <description lang="en-US">Annual refresher</description>
    <launch lang="en-us">${launch}</launch>
  </activity>
  <activity id="${COURSE_IRI}/q1" type="http://adlnet.gov/expapi/activities/cmi.interaction">
    <name>Question 1</name>
  </activity>
</activities></tincan>`;

function zipOf(files: Record<string, string>): Buffer {
  const zip = new AdmZip();
  for (const [name, body] of Object.entries(files)) zip.addFile(name, Buffer.from(body, 'utf8'));
  return zip.toBuffer();
}

const tincanZip = () => zipOf({ 'tincan.xml': tincanXml(), 'story.html': '<html></html>', 'story_content/a.js': '' });

let app: FastifyInstance;
let lrs: MockLrs;
let storage: MemoryStorage;

beforeEach(async () => {
  lrs = createMockLrs();
  storage = new MemoryStorage();
  app = await buildApp({ env: createTestEnv(), prisma: lrs.prisma, storage });
  await app.ready();
});

afterEach(async () => {
  await app.close();
});

const key = () => ({ 'x-api-key': lrs.apiKey });

async function upload(file: Buffer) {
  const { payload, headers } = multipart(file);
  return app.inject({ method: 'POST', url: `${BASE}/courses`, payload, headers: { ...headers, ...key() } });
}

describe('Tin Can course import', () => {
  it('imports a package and stores its files under the course prefix', async () => {
    const res = await upload(tincanZip());
    expect(res.statusCode).toBe(201);
    const course = res.json();
    expect(course).toMatchObject({
      title: 'Fire Safety',
      description: 'Annual refresher',
      launchActivityId: COURSE_IRI,
      launchUrl: 'story.html',
    });
    expect(course.activities.map((a: { id: string }) => a.id)).toEqual([COURSE_IRI, `${COURSE_IRI}/q1`]);
    expect(course.activities[1]).toMatchObject({ name: 'Question 1', launch: null });

    const prefix = lrs.tincanCourses[0]!.storageKey as string;
    expect(prefix.startsWith(`tenants/${lrs.tenantId}/tincan/`)).toBe(true);
    expect([...storage.files.keys()].sort()).toEqual(
      [`${prefix}/story.html`, `${prefix}/story_content/a.js`, `${prefix}/tincan.xml`].sort(),
    );

    const fetched = await app.inject({ method: 'GET', url: `${BASE}/courses/${course.id}`, headers: key() });
    expect(fetched.json()).toEqual(course);
    const list = await app.inject({ method: 'GET', url: `${BASE}/courses`, headers: key() });
    expect(list.json()).toEqual({ data: [course], pagination: { nextCursor: null, hasMore: false } });
  });

  it('uses the title field over the package title', async () => {
    const boundary = '----tincan-boundary';
    const payload = Buffer.concat([
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="title"\r\n\r\nSafety 2026\r\n` +
          `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="course.zip"\r\n` +
          'Content-Type: application/zip\r\n\r\n',
        'utf8',
      ),
      tincanZip(),
      Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8'),
    ]);
    const res = await app.inject({
      method: 'POST',
      url: `${BASE}/courses`,
      payload,
      headers: { 'content-type': `multipart/form-data; boundary=${boundary}`, ...key() },
    });
    expect(res.statusCode).toBe(201);
    expect(res.json().title).toBe('Safety 2026');
  });

  it('accepts an absolute launch URL without a local launch file', async () => {
    const res = await upload(zipOf({ 'tincan.xml': tincanXml('https://cdn.example.com/safety/index.html') }));
    expect(res.statusCode).toBe(201);
    expect(res.json().launchUrl).toBe('https://cdn.example.com/safety/index.html');
  });

  it('resolves a launch URL with a query string to its file', async () => {
    const res = await upload(zipOf({ 'tincan.xml': tincanXml('story.html?lang=en'), 'story.html': '' }));
    expect(res.statusCode).toBe(201);
  });

  it('rejects a package whose launch file is missing and leaves nothing behind', async () => {
    const res = await upload(zipOf({ 'tincan.xml': tincanXml('index_lms.html'), 'story.html': '' }));
    expect(res.statusCode).toBe(422);
    expect(res.json()).toEqual({
      code: 'missing_launch_file',
      message: `Launch file 'index_lms.html' for activity '${COURSE_IRI}' is not in the package`,
    });
    expect(storage.files.size).toBe(0);
    expect(lrs.tincanCourses).toHaveLength(0);
  });

  it.each([
    ['a ZIP without tincan.xml', zipOf({ 'imsmanifest.xml': '<manifest/>' }), 'missing_tincan_xml'],
    ['a bare tincan.xml', Buffer.from(tincanXml(), 'utf8'), 'invalid_package'],
    ['a tincan.xml with no launchable activity', zipOf({ 'tincan.xml': tincanXml().replace(/<launch[^]*?<\/launch>/, '') }), 'no_launch'],
    ['a tincan.xml without a <tincan> root', zipOf({ 'tincan.xml': '<manifest/>' }), 'malformed_xml'],
  ])('rejects %s', async (_label, file, code) => {
    const res = await upload(file);
    expect(res.statusCode).toBe(422);
    expect(res.json().code).toBe(code);
    expect(storage.files.size).toBe(0);
  });

  it('requires an API key', async () => {
    const { payload, headers } = multipart(tincanZip());
    const res = await app.inject({ method: 'POST', url: `${BASE}/courses`, payload, headers });
    expect(res.statusCode).toBe(401);
  });
});

describe('Tin Can course removal', () => {
  it('deletes the course and its files', async () => {
    const course = (await upload(tincanZip())).json();
    const res = await app.inject({ method: 'DELETE', url: `${BASE}/courses/${course.id}`, headers: key() });
    expect(res.statusCode).toBe(204);
    expect(storage.files.size).toBe(0);

    const gone = await app.inject({ method: 'GET', url: `${BASE}/courses/${course.id}`, headers: key() });
    expect(gone.statusCode).toBe(404);
    expect(gone.json()).toEqual({ code: 'course_not_found', message: 'Tin Can course not found' });
  });

  it('returns 404 for a course in another tenant', async () => {
    const course = (await upload(tincanZip())).json();
    lrs.tincanCourses[0]!.tenantId = 'tenant_other';
    const res = await app.inject({ method: 'DELETE', url: `${BASE}/courses/${course.id}`, headers: key() });
    expect(res.statusCode).toBe(404);
    expect(storage.files.size).toBe(3);
  });
});
