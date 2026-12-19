import { randomUUID } from 'node:crypto';

import type { Prisma } from '@prisma/client';

import type { PrismaClient } from '../db/client.js';
import { parseTincanXml, TincanParseError, type ParsedTincanPackage } from '../parser/tincan.js';
import { extractZipToStorage, readZipEntry, ZipExtractionError } from '../parser/zip.js';
import { tenantKey } from '../storage/scoped.js';
import type { StorageAdapter } from '../storage/types.js';
import { resolveHref } from '../validator/checks.js';
import { actorIfi } from '../xapi/ifi.js';
import { ActorSchema } from '../xapi/schema.js';

export class TincanError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'TincanError';
  }
}

export interface TincanPackageSource {
  /** A ZIP containing `tincan.xml` at its root. */
  buffer: Buffer;
}

/** Read and parse `tincan.xml` out of an upload without importing it. */
export async function readTincanPackage(source: TincanPackageSource): Promise<ParsedTincanPackage> {
  if (source.buffer.subarray(0, 2).toString('latin1') !== 'PK') {
    throw new TincanError(422, 'invalid_package', 'A Tin Can package must be a ZIP archive');
  }

  let entry: Buffer | null;
  try {
    entry = await readZipEntry(source.buffer, 'tincan.xml');
  } catch (err) {
    if (err instanceof ZipExtractionError) throw new TincanError(422, 'invalid_package', err.message);
    throw err;
  }
  if (!entry) {
    throw new TincanError(422, 'missing_tincan_xml', 'tincan.xml not found at the root of the package');
  }

  try {
    return parseTincanXml(entry.toString('utf8'));
  } catch (err) {
    if (err instanceof TincanParseError) throw new TincanError(422, err.code, err.message);
    throw err;
  }
}

export interface ImportTincanCourseInput extends TincanPackageSource {
  tenantId: string;
  titleOverride?: string | undefined;
}

export async function importTincanCourse(
  input: ImportTincanCourseInput,
  deps: { prisma: PrismaClient; storage: StorageAdapter },
): Promise<string> {
  const pkg = await readTincanPackage(input);
  const launchUrl = pkg.launchActivity.launch!;
  const courseId = randomUUID();
  const storageKey = tenantKey(input.tenantId, 'tincan', courseId);

  try {
    let files: string[];
    try {
      files = (await extractZipToStorage(input.buffer, deps.storage, storageKey)).files.map((f) => f.path);
    } catch (err) {
      if (err instanceof ZipExtractionError) throw new TincanError(422, 'invalid_package', err.message);
      throw err;
    }

    // An absolute launch URL is hosted elsewhere and is not checked.
    const launchFile = resolveHref(launchUrl);
    if (launchFile !== null && !files.includes(launchFile)) {
      throw new TincanError(
        422,
        'missing_launch_file',
        `Launch file '${launchFile}' for activity '${pkg.launchActivity.id}' is not in the package`,
      );
    }

    await deps.prisma.tincanCourse.create({
      data: {
        id: courseId,
        tenantId: input.tenantId,
        title: input.titleOverride?.trim() || pkg.title,
        description: pkg.launchActivity.description,
        storageKey,
        launchActivityId: pkg.launchActivity.id,
        launchUrl,
        activities: pkg.activities as unknown as Prisma.InputJsonValue,
      },
    });
  } catch (err) {
    await deps.storage.delete(storageKey).catch(() => undefined);
    throw err;
  }

  return courseId;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface LaunchTincanCourseInput {
  tenantId: string;
  courseId: string;
  actor: unknown;
  /** Reuse a registration to resume; a new one is minted when omitted. */
  registration?: string | undefined;
  ttlSeconds: number;
  lrsEndpoint: string;
  contentUrlFor: (claims: { launchId: string; courseId: string }, path: string) => string;
  /** The `Authorization` value the content sends to the LRS for this launch. */
  authorizationFor: (claims: { launchId: string; courseId: string; registration: string; actorIfi: string }) => string;
  now?: Date;
}

export interface TincanLaunchResult {
  url: string;
  registration: string;
  expiresAt: string;
}

/**
 * Compose a launch URL in the Tin Can launch convention: the package entry
 * point plus `endpoint`, `auth`, `actor`, `registration` and `activity_id`.
 */
export async function launchTincanCourse(
  input: LaunchTincanCourseInput,
  prisma: PrismaClient,
): Promise<TincanLaunchResult> {
  const parsed = ActorSchema.safeParse(input.actor);
  if (!parsed.success || parsed.data.objectType === 'Group') {
    throw new TincanError(400, 'invalid_actor', 'actor must be an identified xAPI Agent');
  }
  if (input.registration !== undefined && !UUID.test(input.registration)) {
    throw new TincanError(400, 'invalid_registration', 'registration must be a UUID');
  }
  const course = await prisma.tincanCourse.findFirst({
    where: { id: input.courseId, tenantId: input.tenantId },
    select: { id: true, launchActivityId: true, launchUrl: true },
  });
  if (!course) throw new TincanError(404, 'course_not_found', 'Tin Can course not found');

  const now = input.now ?? new Date();
  const registration = input.registration ?? randomUUID();
  const ifi = actorIfi(parsed.data);
  const expiresAt = new Date(now.getTime() + input.ttlSeconds * 1000);
  const launch = await prisma.tincanLaunch.create({
    data: { id: randomUUID(), tenantId: input.tenantId, courseId: course.id, registration, actorIfi: ifi, expiresAt },
  });

  const base =
    resolveHref(course.launchUrl) === null
      ? course.launchUrl
      : input.contentUrlFor({ launchId: launch.id, courseId: course.id }, course.launchUrl);
  const url = new URL(base);
  url.searchParams.set('endpoint', input.lrsEndpoint);
  url.searchParams.set(
    'auth',
    input.authorizationFor({ launchId: launch.id, courseId: course.id, registration, actorIfi: ifi }),
  );
  url.searchParams.set('actor', JSON.stringify(parsed.data));
  url.searchParams.set('registration', registration);
  url.searchParams.set('activity_id', course.launchActivityId);

  return {
    url: url.toString(),
    registration,
    expiresAt: expiresAt.toISOString(),
  };
}

/**
 * Revoke every open launch of a registration: the LRS refuses their tokens
 * and the package is no longer served to them from then on. Launching the registration again issues a new token.
 */
export async function revokeTincanRegistration(
  input: { tenantId: string; courseId: string; registration: string; now?: Date },
  prisma: PrismaClient,
): Promise<{ registration: string; revoked: number }> {
  if (!UUID.test(input.registration)) {
    throw new TincanError(400, 'invalid_registration', 'registration must be a UUID');
  }
  const where = { tenantId: input.tenantId, courseId: input.courseId, registration: input.registration };
  const launched = await prisma.tincanLaunch.findFirst({ where, select: { id: true } });
  if (!launched) {
    await loadProgressCourse(input, prisma);
    throw new TincanError(404, 'registration_not_found', 'No launches for this registration');
  }
  const { count } = await prisma.tincanLaunch.updateMany({
    where: { ...where, revokedAt: null },
    data: { revokedAt: input.now ?? new Date() },
  });
  return { registration: input.registration, revoked: count };
}

export interface TincanLaunchView {
  id: string;
  createdAt: string;
  expiresAt: string;
  revokedAt: string | null;
}

/**
 * Every launch of a registration, newest first. Unlike the progress view it
 * also answers for a registration whose content has not sent a statement yet.
 */
export async function listTincanLaunches(
  input: { tenantId: string; courseId: string; registration: string },
  prisma: PrismaClient,
): Promise<TincanLaunchView[]> {
  if (!UUID.test(input.registration)) {
    throw new TincanError(400, 'invalid_registration', 'registration must be a UUID');
  }
  const launches = await prisma.tincanLaunch.findMany({
    where: { tenantId: input.tenantId, courseId: input.courseId, registration: input.registration },
    orderBy: { createdAt: 'desc' },
    select: { id: true, createdAt: true, expiresAt: true, revokedAt: true },
  });
  if (launches.length === 0) {
    await loadProgressCourse(input, prisma);
    throw new TincanError(404, 'registration_not_found', 'No launches for this registration');
  }
  return launches.map((l) => ({
    id: l.id,
    createdAt: l.createdAt.toISOString(),
    expiresAt: l.expiresAt.toISOString(),
    revokedAt: l.revokedAt?.toISOString() ?? null,
  }));
}

/** The launch a Tin Can token names, if it is still open. */
export function getActiveTincanLaunch(tenantId: string, launchId: string, prisma: PrismaClient) {
  return prisma.tincanLaunch.findFirst({
    where: { id: launchId, tenantId, revokedAt: null },
    select: { id: true },
  });
}

const VERBS = {
  completed: 'http://adlnet.gov/expapi/verbs/completed',
  passed: 'http://adlnet.gov/expapi/verbs/passed',
  failed: 'http://adlnet.gov/expapi/verbs/failed',
} as const;

export interface TincanRegistrationView {
  registration: string;
  courseId: string;
  actor: unknown;
  completed: boolean;
  /** `passed` → true, `failed` → false, null until the content reports either. */
  success: boolean | null;
  /** Latest `result.score.scaled` reported against the launch activity. */
  score: number | null;
  statementCount: number;
  firstStatementAt: string;
  lastStatementAt: string;
}

interface StatementResult {
  completion?: boolean;
  success?: boolean;
  score?: { scaled?: number };
}

/**
 * Progress of one registration, read from the statements the content sent
 * about the course's activities. Completion, success and score come from
 * statements about the launch activity only; the latest report wins.
 */
export async function getTincanRegistration(
  input: { tenantId: string; courseId: string; registration: string },
  prisma: PrismaClient,
): Promise<TincanRegistrationView> {
  if (!UUID.test(input.registration)) {
    throw new TincanError(400, 'invalid_registration', 'registration must be a UUID');
  }
  const course = await loadProgressCourse(input, prisma);
  const rows = await courseStatements(course, input.tenantId, { registration: input.registration }, prisma);
  if (rows.length === 0) {
    throw new TincanError(404, 'registration_not_found', 'No statements for this registration');
  }
  return summarizeRegistration(input.registration, course, rows);
}

/**
 * Every registration that has statements about the course's activities,
 * most recently active first, summarized as in `getTincanRegistration`.
 * With `actor`, only statements made by that learner count.
 */
export async function listTincanRegistrations(
  input: { tenantId: string; courseId: string; actor?: unknown; limit?: number | undefined },
  prisma: PrismaClient,
): Promise<{ data: TincanRegistrationView[]; hasMore: boolean }> {
  const limit = Math.min(Math.max(input.limit ?? 50, 1), 100);
  const ifi = filterIfi(input.actor);
  const course = await loadProgressCourse(input, prisma);
  const views = await registrationViews(course, input.tenantId, ifi, prisma);
  views.sort((a, b) => b.lastStatementAt.localeCompare(a.lastStatementAt));
  return { data: views.slice(0, limit), hasMore: views.length > limit };
}

export interface TincanCourseSummary {
  courseId: string;
  /** Registrations with statements about the course's activities. */
  registrations: number;
  /** Launched registrations with no such statement yet. */
  unstartedRegistrations: number;
  completed: number;
  passed: number;
  failed: number;
  /** Mean of the registrations' latest scaled scores; null when none reported one. */
  averageScore: number | null;
  lastStatementAt: string | null;
}

/**
 * Course-wide totals over every registration, counted the same way as
 * `listTincanRegistrations` and `listUnstartedTincanRegistrations`.
 * With `actor`, only that learner's statements and launches count.
 */
export async function getTincanCourseSummary(
  input: { tenantId: string; courseId: string; actor?: unknown },
  prisma: PrismaClient,
): Promise<TincanCourseSummary> {
  const ifi = filterIfi(input.actor);
  const course = await loadProgressCourse(input, prisma);
  const views = await registrationViews(course, input.tenantId, ifi, prisma);
  const launches = await prisma.tincanLaunch.findMany({
    where: { tenantId: input.tenantId, courseId: course.id, ...(ifi ? { actorIfi: ifi } : {}) },
    select: { registration: true },
  });

  const started = new Set(views.map((v) => v.registration));
  const unstarted = new Set(launches.map((l) => l.registration).filter((r) => !started.has(r)));
  const scores = views.flatMap((v) => (v.score === null ? [] : [v.score]));
  return {
    courseId: course.id,
    registrations: views.length,
    unstartedRegistrations: unstarted.size,
    completed: views.filter((v) => v.completed).length,
    passed: views.filter((v) => v.success === true).length,
    failed: views.filter((v) => v.success === false).length,
    averageScore: scores.length === 0 ? null : scores.reduce((sum, s) => sum + s, 0) / scores.length,
    lastStatementAt: views.reduce<string | null>(
      (latest, v) => (latest === null || v.lastStatementAt > latest ? v.lastStatementAt : latest),
      null,
    ),
  };
}

export interface TincanUnstartedRegistrationView {
  registration: string;
  courseId: string;
  /** Inverse-functional identifier of the learner the latest launch was issued to. */
  actorIfi: string;
  launchCount: number;
  firstLaunchedAt: string;
  lastLaunchedAt: string;
}

/**
 * Registrations that were launched but whose content has not sent a statement
 * about the course's activities yet, most recently launched first. These never
 * show up in `listTincanRegistrations`. With `actor`, only that learner's
 * launches count.
 */
export async function listUnstartedTincanRegistrations(
  input: { tenantId: string; courseId: string; actor?: unknown; limit?: number | undefined },
  prisma: PrismaClient,
): Promise<{ data: TincanUnstartedRegistrationView[]; hasMore: boolean }> {
  const limit = Math.min(Math.max(input.limit ?? 50, 1), 100);
  const ifi = filterIfi(input.actor);
  const course = await loadProgressCourse(input, prisma);
  const launches = await prisma.tincanLaunch.findMany({
    where: { tenantId: input.tenantId, courseId: course.id, ...(ifi ? { actorIfi: ifi } : {}) },
    orderBy: { createdAt: 'desc' },
    select: { registration: true, actorIfi: true, createdAt: true },
  });

  const byRegistration = new Map<string, TincanUnstartedRegistrationView>();
  for (const launch of launches) {
    const view = byRegistration.get(launch.registration);
    if (view) {
      view.launchCount += 1;
      view.firstLaunchedAt = launch.createdAt.toISOString();
      continue;
    }
    byRegistration.set(launch.registration, {
      registration: launch.registration,
      courseId: course.id,
      actorIfi: launch.actorIfi,
      launchCount: 1,
      firstLaunchedAt: launch.createdAt.toISOString(),
      lastLaunchedAt: launch.createdAt.toISOString(),
    });
  }

  const started = await prisma.xapiStatement.findMany({
    where: {
      tenantId: input.tenantId,
      registration: { in: [...byRegistration.keys()] },
      voided: false,
      objectId: { in: (course.activities as Array<{ id: string }>).map((a) => a.id) },
    },
    distinct: ['registration'],
    select: { registration: true },
  });
  for (const row of started) byRegistration.delete(row.registration!);

  const views = [...byRegistration.values()];
  return { data: views.slice(0, limit), hasMore: views.length > limit };
}

function filterIfi(actor: unknown): string | undefined {
  if (actor === undefined) return undefined;
  const parsed = ActorSchema.safeParse(actor);
  if (!parsed.success || parsed.data.objectType === 'Group') {
    throw new TincanError(400, 'invalid_actor', 'agent must be an identified xAPI Agent');
  }
  return actorIfi(parsed.data);
}

interface ProgressCourse {
  id: string;
  launchActivityId: string;
  activities: unknown;
}

type StatementRow = Awaited<ReturnType<typeof courseStatements>>[number];

async function loadProgressCourse(
  input: { tenantId: string; courseId: string },
  prisma: PrismaClient,
): Promise<ProgressCourse> {
  const course = await prisma.tincanCourse.findFirst({
    where: { id: input.courseId, tenantId: input.tenantId },
    select: { id: true, launchActivityId: true, activities: true },
  });
  if (!course) throw new TincanError(404, 'course_not_found', 'Tin Can course not found');
  return course;
}

function courseStatements(
  course: ProgressCourse,
  tenantId: string,
  filter: { registration?: string; actorIfi?: string | undefined },
  prisma: PrismaClient,
) {
  const activityIds = (course.activities as Array<{ id: string }>).map((a) => a.id);
  return prisma.xapiStatement.findMany({
    where: {
      tenantId,
      ...(filter.registration ? { registration: filter.registration } : {}),
      ...(filter.actorIfi ? { actorIfi: filter.actorIfi } : {}),
      voided: false,
      objectId: { in: activityIds },
    },
    orderBy: { stored: 'asc' },
    select: { registration: true, verbId: true, objectId: true, statement: true, timestamp: true },
  });
}

async function registrationViews(
  course: ProgressCourse,
  tenantId: string,
  actorIfi: string | undefined,
  prisma: PrismaClient,
): Promise<TincanRegistrationView[]> {
  const rows = await courseStatements(course, tenantId, { actorIfi }, prisma);
  const byRegistration = new Map<string, StatementRow[]>();
  for (const row of rows) {
    if (row.registration === null) continue;
    const group = byRegistration.get(row.registration);
    if (group) group.push(row);
    else byRegistration.set(row.registration, [row]);
  }
  return [...byRegistration].map(([registration, group]) => summarizeRegistration(registration, course, group));
}

function summarizeRegistration(
  registration: string,
  course: ProgressCourse,
  rows: StatementRow[],
): TincanRegistrationView {
  let completed = false;
  let success: boolean | null = null;
  let score: number | null = null;
  for (const row of rows) {
    if (row.objectId !== course.launchActivityId) continue;
    const result = (row.statement as { result?: StatementResult }).result ?? {};
    if (row.verbId === VERBS.completed || result.completion === true) completed = true;
    if (row.verbId === VERBS.passed) success = true;
    else if (row.verbId === VERBS.failed) success = false;
    else if (typeof result.success === 'boolean') success = result.success;
    if (typeof result.score?.scaled === 'number') score = result.score.scaled;
  }

  const times = rows.map((r) => r.timestamp.getTime());
  return {
    registration,
    courseId: course.id,
    actor: (rows[0]!.statement as { actor?: unknown }).actor ?? null,
    completed,
    success,
    score,
    statementCount: rows.length,
    firstStatementAt: new Date(Math.min(...times)).toISOString(),
    lastStatementAt: new Date(Math.max(...times)).toISOString(),
  };
}
