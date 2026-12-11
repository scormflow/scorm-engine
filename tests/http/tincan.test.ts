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

const ACTOR = { objectType: 'Agent', mbox: 'mailto:ada@example.com', name: 'Ada' };
const XAPI = { 'x-experience-api-version': '1.0.3' };

async function launch(courseId: string, body: Record<string, unknown> = { actor: ACTOR }) {
  return app.inject({
    method: 'POST',
    url: `${BASE}/courses/${courseId}/launch`,
    headers: { ...key(), host: 'lms.test' },
    payload: body,
  });
}

/** Read a launch URL the way Tin Can content does. */
function launchParams(launchUrl: string) {
  const url = new URL(launchUrl);
  return {
    url,
    endpoint: url.searchParams.get('endpoint')!,
    actor: JSON.parse(url.searchParams.get('actor')!),
    registration: url.searchParams.get('registration')!,
    activityId: url.searchParams.get('activity_id')!,
    headers: { authorization: url.searchParams.get('auth')!, ...XAPI },
  };
}

const statementFor = (actor: unknown, registration: string, extra: Record<string, unknown> = {}) => ({
  actor,
  verb: { id: 'http://adlnet.gov/expapi/verbs/experienced' },
  object: { id: COURSE_IRI },
  context: { registration },
  ...extra,
});

describe('Tin Can launch', () => {
  it('launches a hosted package against the built-in LRS', async () => {
    const course = (await upload(tincanZip())).json();
    const res = await launch(course.id);
    expect(res.statusCode).toBe(200);
    const body = res.json();
    const p = launchParams(body.url);

    expect(p.url.pathname).toMatch(/^\/api\/v1\/tincan\/content\/[^/]+\/story\.html$/);
    expect(p.endpoint).toBe('http://lms.test/api/v1/xapi/');
    expect(p.actor).toEqual(ACTOR);
    expect(p.activityId).toBe(COURSE_IRI);
    expect(p.registration).toBe(body.registration);
    expect(p.registration).toMatch(/^[0-9a-f-]{36}$/);
    expect(p.headers.authorization.startsWith('Basic ')).toBe(true);
    expect(Date.parse(body.expiresAt)).toBeGreaterThan(Date.now());

    const page = await app.inject({ method: 'GET', url: p.url.pathname });
    expect(page.statusCode).toBe(200);
    expect(page.headers['content-type']).toContain('text/html');
    const asset = await app.inject({ method: 'GET', url: p.url.pathname.replace('story.html', 'story_content/a.js') });
    expect(asset.statusCode).toBe(200);

    const sent = await app.inject({
      method: 'POST',
      url: '/api/v1/xapi/statements',
      headers: p.headers,
      payload: statementFor(p.actor, p.registration),
    });
    expect(sent.statusCode).toBe(200);
    const read = await app.inject({ method: 'GET', url: '/api/v1/xapi/statements', headers: p.headers });
    expect(read.statusCode).toBe(200);
    expect(read.json().statements).toHaveLength(1);
  });

  it('resumes a given registration and builds the actor from learnerId', async () => {
    const course = (await upload(tincanZip())).json();
    const registration = '6f1c2a3b-4d5e-4f60-8a71-92b3c4d5e6f7';
    const res = await launch(course.id, { learnerId: 'u-42', learnerName: 'Grace', registration });
    expect(res.statusCode).toBe(200);
    const p = launchParams(res.json().url);
    expect(p.registration).toBe(registration);
    expect(p.actor).toEqual({
      objectType: 'Agent',
      name: 'Grace',
      account: { homePage: createTestEnv().XAPI_AUTHORITY_HOMEPAGE, name: 'u-42' },
    });
  });

  it('keeps an absolute launch URL and appends the launch parameters', async () => {
    const course = (await upload(zipOf({ 'tincan.xml': tincanXml('https://cdn.example.com/safety/index.html?v=2') }))).json();
    const p = launchParams((await launch(course.id)).json().url);
    expect(`${p.url.origin}${p.url.pathname}`).toBe('https://cdn.example.com/safety/index.html');
    expect(p.url.searchParams.get('v')).toBe('2');
    expect(p.endpoint).toBe('http://lms.test/api/v1/xapi/');
  });

  it.each([
    ['no learner', {}, 'invalid_request'],
    ['a Group actor', { actor: { objectType: 'Group', mbox: 'mailto:team@example.com' } }, 'invalid_actor'],
    ['a non-UUID registration', { actor: ACTOR, registration: 'attempt-1' }, 'invalid_registration'],
  ])('rejects %s', async (_label, body, code) => {
    const course = (await upload(tincanZip())).json();
    const res = await launch(course.id, body);
    expect(res.statusCode).toBe(400);
    expect(res.json().code).toBe(code);
  });

  it('404s an unknown course and requires an API key', async () => {
    const res = await launch('missing');
    expect(res.statusCode).toBe(404);
    expect(res.json().code).toBe('course_not_found');
    const anon = await app.inject({ method: 'POST', url: `${BASE}/courses/missing/launch`, payload: { actor: ACTOR } });
    expect(anon.statusCode).toBe(401);
  });

  it('scopes the launch token to its own learner and registration', async () => {
    const course = (await upload(tincanZip())).json();
    const p = launchParams((await launch(course.id)).json().url);
    const other = launchParams((await launch(course.id, { actor: { mbox: 'mailto:eve@example.com' } })).json().url);
    const theirs = await app.inject({
      method: 'POST',
      url: '/api/v1/xapi/statements',
      headers: other.headers,
      payload: statementFor(other.actor, other.registration),
    });
    expect(theirs.statusCode).toBe(200);
    const theirId = theirs.json()[0] as string;
    const before = lrs.statements.length;

    const post = (payload: object) =>
      app.inject({ method: 'POST', url: '/api/v1/xapi/statements', headers: p.headers, payload });
    expect((await post(statementFor(other.actor, p.registration))).statusCode).toBe(403);
    expect((await post(statementFor(p.actor, other.registration))).statusCode).toBe(403);
    const voiding = await post(
      statementFor(p.actor, p.registration, {
        verb: { id: 'http://adlnet.gov/expapi/verbs/voided' },
        object: { objectType: 'StatementRef', id: theirId },
      }),
    );
    expect(voiding.statusCode).toBe(403);
    expect(lrs.statements.length).toBe(before);

    const crossReg = await app.inject({
      method: 'GET',
      url: `/api/v1/xapi/statements?registration=${other.registration}`,
      headers: p.headers,
    });
    expect(crossReg.statusCode).toBe(403);
    const byId = await app.inject({ method: 'GET', url: `/api/v1/xapi/statements?statementId=${theirId}`, headers: p.headers });
    expect(byId.statusCode).toBe(404);

    const qs = new URLSearchParams({ activityId: COURSE_IRI, agent: JSON.stringify(other.actor), stateId: 'resume' });
    const otherAgent = await app.inject({ method: 'GET', url: `/api/v1/xapi/activities/state?${qs}`, headers: p.headers });
    expect(otherAgent.statusCode).toBe(403);
  });

  it('refuses content requests without a valid token or with a bad path', async () => {
    const course = (await upload(tincanZip())).json();
    const { url } = launchParams((await launch(course.id)).json().url);
    const token = url.pathname.split('/')[5];

    expect((await app.inject({ method: 'GET', url: `${BASE}/content/not-a-token/story.html` })).statusCode).toBe(401);
    expect((await app.inject({ method: 'GET', url: `${BASE}/content/${token}/missing.html` })).statusCode).toBe(404);
    expect((await app.inject({ method: 'GET', url: `${BASE}/content/${token}/a/../../x` })).statusCode).toBe(400);
  });
});

describe('Tin Can registration progress', () => {
  const verb = (name: string) => ({ id: `http://adlnet.gov/expapi/verbs/${name}` });

  async function launchAndSend(
    courseId: string,
    statements: Array<Record<string, unknown>>,
    body: Record<string, unknown> = { actor: ACTOR },
  ) {
    const p = launchParams((await launch(courseId, body)).json().url);
    for (const extra of statements) {
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/xapi/statements',
        headers: p.headers,
        payload: statementFor(p.actor, p.registration, extra),
      });
      expect(res.statusCode).toBe(200);
    }
    return p;
  }

  const progress = (courseId: string, registration: string) =>
    app.inject({ method: 'GET', url: `${BASE}/courses/${courseId}/registrations/${registration}`, headers: key() });

  it('reports completion, success and score from the launch activity', async () => {
    const course = (await upload(tincanZip())).json();
    const p = await launchAndSend(course.id, [
      { verb: verb('attempted'), timestamp: '2026-12-01T10:00:00Z' },
      { verb: verb('answered'), object: { id: `${COURSE_IRI}/q1` }, result: { success: false }, timestamp: '2026-12-01T10:05:00Z' },
      { verb: verb('failed'), result: { score: { scaled: 0.4 } }, timestamp: '2026-12-01T10:10:00Z' },
      { verb: verb('passed'), result: { completion: true, score: { scaled: 0.9 } }, timestamp: '2026-12-01T10:20:00Z' },
    ]);

    const res = await progress(course.id, p.registration);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      registration: p.registration,
      courseId: course.id,
      actor: ACTOR,
      completed: true,
      success: true,
      score: 0.9,
      statementCount: 4,
      firstStatementAt: '2026-12-01T10:00:00.000Z',
      lastStatementAt: '2026-12-01T10:20:00.000Z',
    });
  });

  it('leaves success unknown and ignores interaction results until the course reports', async () => {
    const course = (await upload(tincanZip())).json();
    const p = await launchAndSend(course.id, [
      { verb: verb('answered'), object: { id: `${COURSE_IRI}/q1` }, result: { success: true, completion: true } },
      { verb: verb('completed') },
    ]);
    expect((await progress(course.id, p.registration)).json()).toMatchObject({
      completed: true,
      success: null,
      score: null,
      statementCount: 2,
    });
  });

  it('skips voided statements', async () => {
    const course = (await upload(tincanZip())).json();
    const p = await launchAndSend(course.id, [{ verb: verb('failed') }]);
    lrs.statements[0]!.voided = true;
    expect((await progress(course.id, p.registration)).json().code).toBe('registration_not_found');
  });

  it.each([
    ['a non-UUID registration', 'attempt-1', 400, 'invalid_registration'],
    ['a registration with no statements', '6f1c2a3b-4d5e-4f60-8a71-92b3c4d5e6f7', 404, 'registration_not_found'],
  ])('rejects %s', async (_label, registration, status, code) => {
    const course = (await upload(tincanZip())).json();
    const res = await progress(course.id, registration);
    expect(res.statusCode).toBe(status);
    expect(res.json().code).toBe(code);
  });

  it('404s another course and requires an API key', async () => {
    const course = (await upload(tincanZip())).json();
    const p = await launchAndSend(course.id, [{ verb: verb('completed') }]);
    expect((await progress('missing', p.registration)).json().code).toBe('course_not_found');
    const anon = await app.inject({ method: 'GET', url: `${BASE}/courses/${course.id}/registrations/${p.registration}` });
    expect(anon.statusCode).toBe(401);
  });

  const list = (courseId: string, query = '') =>
    app.inject({ method: 'GET', url: `${BASE}/courses/${courseId}/registrations${query}`, headers: key() });

  it('lists registrations with statements, most recently active first', async () => {
    const course = (await upload(tincanZip())).json();
    const first = await launchAndSend(course.id, [
      { verb: verb('completed'), timestamp: '2026-12-01T10:00:00Z' },
      { verb: verb('passed'), result: { score: { scaled: 0.8 } }, timestamp: '2026-12-01T10:05:00Z' },
    ]);
    const second = await launchAndSend(course.id, [{ verb: verb('attempted'), timestamp: '2026-12-02T09:00:00Z' }]);
    await launch(course.id);
    const unregistered = await app.inject({
      method: 'POST',
      url: '/api/v1/xapi/statements',
      headers: { ...key(), ...XAPI },
      payload: { ...statementFor(ACTOR, first.registration), context: undefined },
    });
    expect(unregistered.statusCode).toBe(200);

    const res = await list(course.id);
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.pagination).toEqual({ nextCursor: null, hasMore: false });
    expect(body.data.map((r: { registration: string }) => r.registration)).toEqual([
      second.registration,
      first.registration,
    ]);
    expect(body.data[1]).toMatchObject({ completed: true, success: true, score: 0.8, statementCount: 2 });
    expect(body.data[0]).toMatchObject({ completed: false, success: null, statementCount: 1 });

    const page = (await list(course.id, '?limit=1')).json();
    expect(page.data).toHaveLength(1);
    expect(page.pagination.hasMore).toBe(true);
  });

  it('filters the list to one learner by agent or learnerId', async () => {
    const course = (await upload(tincanZip())).json();
    const ada = await launchAndSend(course.id, [{ verb: verb('completed'), timestamp: '2026-12-01T10:00:00Z' }]);
    const grace = await launchAndSend(course.id, [{ verb: verb('attempted'), timestamp: '2026-12-02T10:00:00Z' }], {
      learnerId: 'u-42',
    });
    const registrations = async (query: string) =>
      (await list(course.id, query)).json().data.map((r: { registration: string }) => r.registration);

    const agent = encodeURIComponent(JSON.stringify({ mbox: 'mailto:ADA@example.com' }));
    expect(await registrations(`?agent=${agent}`)).toEqual([ada.registration]);
    expect(await registrations('?learnerId=u-42')).toEqual([grace.registration]);
    expect(await registrations('?learnerId=nobody')).toEqual([]);
  });

  it.each([
    ['malformed JSON', '?agent=%7Bmbox', 'invalid_actor'],
    ['a Group', `?agent=${encodeURIComponent(JSON.stringify({ objectType: 'Group', mbox: 'mailto:t@example.com' }))}`, 'invalid_actor'],
    ['an agent without an identifier', `?agent=${encodeURIComponent(JSON.stringify({ name: 'Ada' }))}`, 'invalid_actor'],
  ])('rejects %s as the list filter', async (_label, query, code) => {
    const course = (await upload(tincanZip())).json();
    const res = await list(course.id, query);
    expect(res.statusCode).toBe(400);
    expect(res.json().code).toBe(code);
  });

  it('404s an unknown course when listing and requires an API key', async () => {
    expect((await list('missing')).json().code).toBe('course_not_found');
    const course = (await upload(tincanZip())).json();
    const anon = await app.inject({ method: 'GET', url: `${BASE}/courses/${course.id}/registrations` });
    expect(anon.statusCode).toBe(401);
  });
});

describe('Tin Can launch revocation', () => {
  const revoke = (courseId: string, registration: string) =>
    app.inject({ method: 'POST', url: `${BASE}/courses/${courseId}/registrations/${registration}/revoke`, headers: key() });

  const send = (p: ReturnType<typeof launchParams>) =>
    app.inject({
      method: 'POST',
      url: '/api/v1/xapi/statements',
      headers: p.headers,
      payload: statementFor(p.actor, p.registration),
    });

  it('refuses every open launch of the registration and leaves others working', async () => {
    const course = (await upload(tincanZip())).json();
    const first = launchParams((await launch(course.id)).json().url);
    const resumed = launchParams((await launch(course.id, { actor: ACTOR, registration: first.registration })).json().url);
    const other = launchParams((await launch(course.id)).json().url);
    expect((await send(first)).statusCode).toBe(200);

    const res = await revoke(course.id, first.registration);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ registration: first.registration, revoked: 2 });

    for (const p of [first, resumed]) {
      const refused = await send(p);
      expect(refused.statusCode).toBe(401);
      expect(refused.json().code).toBe('invalid_session');
      const read = await app.inject({ method: 'GET', url: '/api/v1/xapi/statements', headers: p.headers });
      expect(read.statusCode).toBe(401);
    }
    expect((await send(other)).statusCode).toBe(200);

    const progress = await app.inject({
      method: 'GET',
      url: `${BASE}/courses/${course.id}/registrations/${first.registration}`,
      headers: key(),
    });
    expect(progress.json().statementCount).toBe(1);
  });

  it('stops serving the package to revoked launches', async () => {
    const course = (await upload(tincanZip())).json();
    const p = launchParams((await launch(course.id)).json().url);
    const other = launchParams((await launch(course.id)).json().url);
    expect((await app.inject({ method: 'GET', url: p.url.pathname })).statusCode).toBe(200);

    await revoke(course.id, p.registration);
    const page = await app.inject({ method: 'GET', url: p.url.pathname });
    expect(page.statusCode).toBe(401);
    expect(page.json().code).toBe('unauthorized');
    const asset = await app.inject({ method: 'GET', url: p.url.pathname.replace('story.html', 'story_content/a.js') });
    expect(asset.statusCode).toBe(401);
    expect((await app.inject({ method: 'GET', url: other.url.pathname })).statusCode).toBe(200);

    const again = launchParams((await launch(course.id, { actor: ACTOR, registration: p.registration })).json().url);
    expect((await app.inject({ method: 'GET', url: again.url.pathname })).statusCode).toBe(200);
  });

  it('refuses a content token that names no launch', async () => {
    const course = (await upload(tincanZip())).json();
    const p = launchParams((await launch(course.id)).json().url);
    const { launchId: _launchId, iat: _iat, exp: _exp, ...claims } = app.jwt.decode<Record<string, unknown>>(
      p.url.pathname.split('/')[5]!,
    )!;
    const token = app.jwt.sign(claims, { expiresIn: 60 });
    expect((await app.inject({ method: 'GET', url: `${BASE}/content/${token}/story.html` })).statusCode).toBe(401);
  });

  it('is idempotent and lets the registration be launched again', async () => {
    const course = (await upload(tincanZip())).json();
    const p = launchParams((await launch(course.id)).json().url);
    await revoke(course.id, p.registration);

    expect((await revoke(course.id, p.registration)).json()).toEqual({ registration: p.registration, revoked: 0 });
    const again = launchParams((await launch(course.id, { actor: ACTOR, registration: p.registration })).json().url);
    expect((await send(again)).statusCode).toBe(200);
    expect((await send(p)).statusCode).toBe(401);
  });

  it('refuses a token whose launch no longer exists', async () => {
    const course = (await upload(tincanZip())).json();
    const p = launchParams((await launch(course.id)).json().url);
    lrs.tincanLaunches.length = 0;
    expect((await send(p)).statusCode).toBe(401);
    expect((await app.inject({ method: 'GET', url: p.url.pathname })).statusCode).toBe(401);
  });

  it('refuses a token that names no launch', async () => {
    const course = (await upload(tincanZip())).json();
    const p = launchParams((await launch(course.id)).json().url);
    const { launchId: _launchId, iat: _iat, exp: _exp, ...claims } = app.jwt.decode<Record<string, unknown>>(
      Buffer.from(p.headers.authorization.slice(6), 'base64').toString('utf8').slice('tincan:'.length),
    )!;
    const jwt = app.jwt.sign(claims, { expiresIn: 60 });
    const headers = { ...p.headers, authorization: `Basic ${Buffer.from(`tincan:${jwt}`).toString('base64')}` };
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/xapi/statements',
      headers,
      payload: statementFor(p.actor, p.registration),
    });
    expect(res.statusCode).toBe(401);
  });

  it('404s a registration that was never launched or another course, and requires an API key', async () => {
    const course = (await upload(tincanZip())).json();
    const p = launchParams((await launch(course.id)).json().url);

    const never = await revoke(course.id, '6f1c2a3b-4d5e-4f60-8a71-92b3c4d5e6f7');
    expect(never.statusCode).toBe(404);
    expect(never.json().code).toBe('registration_not_found');
    expect((await revoke('missing', p.registration)).json().code).toBe('course_not_found');
    expect((await revoke(course.id, 'attempt-1')).json().code).toBe('invalid_registration');

    lrs.tincanCourses[0]!.tenantId = 'tenant_other';
    lrs.tincanLaunches[0]!.tenantId = 'tenant_other';
    expect((await revoke(course.id, p.registration)).statusCode).toBe(404);

    const anon = await app.inject({
      method: 'POST',
      url: `${BASE}/courses/${course.id}/registrations/${p.registration}/revoke`,
    });
    expect(anon.statusCode).toBe(401);
  });
});

describe('Tin Can registration launches', () => {
  const launches = (courseId: string, registration: string) =>
    app.inject({ method: 'GET', url: `${BASE}/courses/${courseId}/registrations/${registration}/launches`, headers: key() });

  it('lists a registration that has sent no statements, newest first, with revocations', async () => {
    const course = (await upload(tincanZip())).json();
    const first = launchParams((await launch(course.id)).json().url);
    lrs.tincanLaunches[0]!.createdAt = new Date('2026-01-01T00:00:00Z');
    await app.inject({
      method: 'POST',
      url: `${BASE}/courses/${course.id}/registrations/${first.registration}/revoke`,
      headers: key(),
    });
    const resumed = (await launch(course.id, { actor: ACTOR, registration: first.registration })).json();
    await launch(course.id);

    const progress = await app.inject({
      method: 'GET',
      url: `${BASE}/courses/${course.id}/registrations/${first.registration}`,
      headers: key(),
    });
    expect(progress.json().code).toBe('registration_not_found');

    const res = await launches(course.id, first.registration);
    expect(res.statusCode).toBe(200);
    const { data } = res.json();
    expect(data).toHaveLength(2);
    expect(data[0]).toEqual({
      id: lrs.tincanLaunches[1]!.id,
      createdAt: expect.any(String),
      expiresAt: resumed.expiresAt,
      revokedAt: null,
    });
    expect(data[1]).toMatchObject({ id: lrs.tincanLaunches[0]!.id, createdAt: '2026-01-01T00:00:00.000Z' });
    expect(Date.parse(data[1].revokedAt)).not.toBeNaN();
  });

  it('404s a registration that was never launched or another tenant, and requires an API key', async () => {
    const course = (await upload(tincanZip())).json();
    const p = launchParams((await launch(course.id)).json().url);

    const never = await launches(course.id, '6f1c2a3b-4d5e-4f60-8a71-92b3c4d5e6f7');
    expect(never.statusCode).toBe(404);
    expect(never.json().code).toBe('registration_not_found');
    expect((await launches('missing', p.registration)).json().code).toBe('course_not_found');
    const invalid = await launches(course.id, 'attempt-1');
    expect(invalid.statusCode).toBe(400);
    expect(invalid.json().code).toBe('invalid_registration');

    lrs.tincanCourses[0]!.tenantId = 'tenant_other';
    lrs.tincanLaunches[0]!.tenantId = 'tenant_other';
    expect((await launches(course.id, p.registration)).json().code).toBe('course_not_found');

    const anon = await app.inject({
      method: 'GET',
      url: `${BASE}/courses/${course.id}/registrations/${p.registration}/launches`,
    });
    expect(anon.statusCode).toBe(401);
  });
});

describe('Tin Can unstarted registrations', () => {
  const unstarted = (courseId: string, query = '') =>
    app.inject({ method: 'GET', url: `${BASE}/courses/${courseId}/unstarted-registrations${query}`, headers: key() });

  const send = (p: ReturnType<typeof launchParams>, extra: Record<string, unknown> = {}) =>
    app.inject({
      method: 'POST',
      url: '/api/v1/xapi/statements',
      headers: p.headers,
      payload: statementFor(p.actor, p.registration, extra),
    });

  it('lists launched registrations that sent no statement about the course, latest launch first', async () => {
    const course = (await upload(tincanZip())).json();
    const silent = launchParams((await launch(course.id)).json().url);
    await launch(course.id, { actor: ACTOR, registration: silent.registration });
    const offCourse = launchParams((await launch(course.id, { learnerId: 'u-42' })).json().url);
    const started = launchParams((await launch(course.id)).json().url);
    const [first, resumed, other] = lrs.tincanLaunches;
    first!.createdAt = new Date('2026-12-01T09:00:00Z');
    resumed!.createdAt = new Date('2026-12-01T10:00:00Z');
    other!.createdAt = new Date('2026-12-02T09:00:00Z');
    expect((await send(offCourse, { object: { id: 'https://example.com/elsewhere' } })).statusCode).toBe(200);
    expect((await send(started, { object: { id: `${COURSE_IRI}/q1` } })).statusCode).toBe(200);

    const res = await unstarted(course.id);
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.pagination).toEqual({ nextCursor: null, hasMore: false });
    expect(body.data).toEqual([
      {
        registration: offCourse.registration,
        courseId: course.id,
        actorIfi: `account:${createTestEnv().XAPI_AUTHORITY_HOMEPAGE}|u-42`,
        launchCount: 1,
        firstLaunchedAt: '2026-12-02T09:00:00.000Z',
        lastLaunchedAt: '2026-12-02T09:00:00.000Z',
      },
      {
        registration: silent.registration,
        courseId: course.id,
        actorIfi: 'mbox:mailto:ada@example.com',
        launchCount: 2,
        firstLaunchedAt: '2026-12-01T09:00:00.000Z',
        lastLaunchedAt: '2026-12-01T10:00:00.000Z',
      },
    ]);

    const page = (await unstarted(course.id, '?limit=1')).json();
    expect(page.data.map((r: { registration: string }) => r.registration)).toEqual([offCourse.registration]);
    expect(page.pagination.hasMore).toBe(true);
  });

  it('counts a registration as started once a statement is stored, even after revocation', async () => {
    const course = (await upload(tincanZip())).json();
    const p = launchParams((await launch(course.id)).json().url);
    expect((await send(p)).statusCode).toBe(200);
    await app.inject({
      method: 'POST',
      url: `${BASE}/courses/${course.id}/registrations/${p.registration}/revoke`,
      headers: key(),
    });
    expect((await unstarted(course.id)).json().data).toEqual([]);
  });

  it('filters to one learner by agent or learnerId', async () => {
    const course = (await upload(tincanZip())).json();
    const ada = launchParams((await launch(course.id)).json().url);
    const grace = launchParams((await launch(course.id, { learnerId: 'u-42' })).json().url);
    const registrations = async (query: string) =>
      (await unstarted(course.id, query)).json().data.map((r: { registration: string }) => r.registration);

    const agent = encodeURIComponent(JSON.stringify({ mbox: 'mailto:ADA@example.com' }));
    expect(await registrations(`?agent=${agent}`)).toEqual([ada.registration]);
    expect(await registrations('?learnerId=u-42')).toEqual([grace.registration]);
    expect(await registrations('?learnerId=nobody')).toEqual([]);

    const malformed = await unstarted(course.id, '?agent=%7Bmbox');
    expect(malformed.statusCode).toBe(400);
    expect(malformed.json().code).toBe('invalid_actor');
  });

  it("404s an unknown course, leaves out other tenants' launches and requires an API key", async () => {
    expect((await unstarted('missing')).json().code).toBe('course_not_found');
    const course = (await upload(tincanZip())).json();
    await launch(course.id);
    lrs.tincanLaunches[0]!.tenantId = 'tenant_other';
    expect((await unstarted(course.id)).json().data).toEqual([]);

    const anon = await app.inject({ method: 'GET', url: `${BASE}/courses/${course.id}/unstarted-registrations` });
    expect(anon.statusCode).toBe(401);
  });
});

describe('Tin Can course summary', () => {
  const verb = (name: string) => ({ id: `http://adlnet.gov/expapi/verbs/${name}` });
  const summary = (courseId: string, query = '') =>
    app.inject({ method: 'GET', url: `${BASE}/courses/${courseId}/summary${query}`, headers: key() });

  async function launchAndSend(
    courseId: string,
    statements: Array<Record<string, unknown>>,
    body?: Record<string, unknown>,
  ) {
    const p = launchParams((await launch(courseId, body)).json().url);
    for (const extra of statements) {
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/xapi/statements',
        headers: p.headers,
        payload: statementFor(p.actor, p.registration, extra),
      });
      expect(res.statusCode).toBe(200);
    }
    return p;
  }

  it('totals started and unstarted registrations, outcomes and the mean score', async () => {
    const course = (await upload(tincanZip())).json();
    await launchAndSend(course.id, [
      { verb: verb('passed'), result: { completion: true, score: { scaled: 1 } }, timestamp: '2026-12-02T09:00:00Z' },
    ]);
    await launchAndSend(course.id, [
      { verb: verb('failed'), result: { score: { scaled: 0.5 } }, timestamp: '2026-12-03T09:00:00Z' },
    ]);
    await launchAndSend(course.id, [{ verb: verb('experienced'), timestamp: '2026-12-01T09:00:00Z' }]);
    await launchAndSend(course.id, [
      { object: { id: 'https://example.com/elsewhere' }, timestamp: '2026-12-04T09:00:00Z' },
    ]);
    const silent = launchParams((await launch(course.id)).json().url);
    await launch(course.id, { actor: ACTOR, registration: silent.registration });

    const res = await summary(course.id);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      courseId: course.id,
      registrations: 3,
      unstartedRegistrations: 2,
      completed: 1,
      passed: 1,
      failed: 1,
      averageScore: 0.75,
      lastStatementAt: '2026-12-03T09:00:00.000Z',
    });
  });

  it('reports zeros and nulls for a course nobody launched', async () => {
    const course = (await upload(tincanZip())).json();
    expect((await summary(course.id)).json()).toEqual({
      courseId: course.id,
      registrations: 0,
      unstartedRegistrations: 0,
      completed: 0,
      passed: 0,
      failed: 0,
      averageScore: null,
      lastStatementAt: null,
    });
  });

  it('totals one learner by agent or learnerId', async () => {
    const course = (await upload(tincanZip())).json();
    await launchAndSend(course.id, [{ verb: verb('passed'), result: { score: { scaled: 0.9 } } }]);
    await launchAndSend(course.id, [{ verb: verb('failed'), result: { score: { scaled: 0.3 } } }], { learnerId: 'u-42' });
    await launch(course.id, { learnerId: 'u-42' });

    const agent = encodeURIComponent(JSON.stringify({ mbox: 'mailto:ADA@example.com' }));
    expect((await summary(course.id, `?agent=${agent}`)).json()).toMatchObject({
      registrations: 1,
      unstartedRegistrations: 0,
      passed: 1,
      failed: 0,
      averageScore: 0.9,
    });
    expect((await summary(course.id, '?learnerId=u-42')).json()).toMatchObject({
      registrations: 1,
      unstartedRegistrations: 1,
      passed: 0,
      failed: 1,
      averageScore: 0.3,
    });
    expect((await summary(course.id, '?learnerId=nobody')).json()).toMatchObject({
      registrations: 0,
      unstartedRegistrations: 0,
      averageScore: null,
      lastStatementAt: null,
    });

    const malformed = await summary(course.id, '?agent=%7Bmbox');
    expect(malformed.statusCode).toBe(400);
    expect(malformed.json().code).toBe('invalid_actor');
    const group = await summary(course.id, `?agent=${encodeURIComponent(JSON.stringify({ objectType: 'Group', member: [] }))}`);
    expect(group.statusCode).toBe(400);
    expect(group.json().code).toBe('invalid_actor');
  });

  it("404s an unknown course, leaves out other tenants' data and requires an API key", async () => {
    expect((await summary('missing')).json().code).toBe('course_not_found');
    const course = (await upload(tincanZip())).json();
    await launchAndSend(course.id, [{ verb: verb('completed') }]);
    await launch(course.id);
    for (const row of lrs.tincanLaunches) row.tenantId = 'tenant_other';
    lrs.statements[0]!.tenantId = 'tenant_other';
    expect((await summary(course.id)).json()).toMatchObject({ registrations: 0, unstartedRegistrations: 0, completed: 0 });

    const anon = await app.inject({ method: 'GET', url: `${BASE}/courses/${course.id}/summary` });
    expect(anon.statusCode).toBe(401);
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
