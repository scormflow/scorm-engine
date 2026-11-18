import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

import type { Dispatch, DispatchGroup, PrismaClient } from '@prisma/client';

import type { StorageAdapter } from '../storage/types.js';
import { SPEC_VERSION, startOrResumeAttempt, type StartedAttempt } from '../tracking/index.js';
import type { VersionFile } from '../versioning/diff.js';
import type { EventSink } from '../webhooks/events.js';
import { buildWrapperPackage, type WrapperContent, type ZipFile } from './package.js';

/**
 * SCORM dispatch: a lesson, a chapter or a whole topic, re-exported for a
 * third-party LMS.
 *
 * The downloaded package carries only the dispatch id and key; every launch
 * from the external LMS comes back here, so the engine tracks it like a
 * native attempt and can cut it off at any time.
 */

export class DispatchError extends Error {
  constructor(
    public readonly status: 400 | 401 | 403 | 404 | 409,
    public readonly code: string,
    message: string,
    public readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'DispatchError';
  }
}

export interface DispatchDeps {
  prisma: PrismaClient;
  /** Needed only to download packages with embedded content. */
  storage?: StorageAdapter | undefined;
  events?: EventSink | undefined;
}

export type DispatchStatus = 'active' | 'disabled' | 'expired' | 'revoked';

export interface DispatchView {
  id: string;
  /** Exactly one of lessonId, chapterId and topicId is set. */
  lessonId: string | null;
  chapterId: string | null;
  topicId: string | null;
  groupId: string | null;
  key: string;
  status: DispatchStatus;
  enabled: boolean;
  allowedDomains: string[];
  maxRegistrations: number | null;
  /** Distinct learners who have launched through the dispatch. */
  registrations: number;
  expiresAt: string | null;
  revokedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface DispatchGroupView {
  id: string;
  /** Exactly one of lessonId, chapterId and topicId is set. */
  lessonId: string | null;
  chapterId: string | null;
  topicId: string | null;
  name: string;
  /** Dispatches in the group, and how many of them can currently be launched. */
  dispatches: number;
  active: number;
  createdAt: string;
  updatedAt: string;
}

export interface DispatchLaunch {
  tenantId: string;
  dispatchId: string;
  started: StartedAttempt;
}

type Body = Record<string, unknown> | null | undefined;

const MAX_DOMAINS = 50;
const MAX_LEARNER_ID = 255;
const MAX_NAME = 200;
const HOSTNAME = /^[a-z0-9-]+(\.[a-z0-9-]+)*$/;
// The package is built in memory as a plain (non-ZIP64) zip.
const MAX_EMBED_BYTES = 1024 ** 3;
const MAX_EMBED_FILES = 65_000;

export function createDispatchService(deps: DispatchDeps) {
  const { prisma } = deps;

  async function find(tenantId: string, id: string): Promise<Dispatch> {
    const dispatch = await prisma.dispatch.findFirst({ where: { id, tenantId } });
    if (!dispatch) throw new DispatchError(404, 'dispatch_not_found', 'Dispatch not found');
    return dispatch;
  }

  async function findGroup(tenantId: string, id: string): Promise<DispatchGroup> {
    const group = await prisma.dispatchGroup.findFirst({ where: { id, tenantId } });
    if (!group) throw new DispatchError(404, 'dispatch_group_not_found', 'Dispatch group not found');
    return group;
  }

  async function groupView(group: DispatchGroup): Promise<DispatchGroupView> {
    const members = await prisma.dispatch.findMany({ where: { groupId: group.id } });
    const now = new Date();
    return {
      id: group.id,
      lessonId: group.lessonId,
      chapterId: group.chapterId,
      topicId: group.topicId,
      name: group.name,
      dispatches: members.length,
      active: members.filter((d) => statusOf(d, now) === 'active').length,
      createdAt: group.createdAt.toISOString(),
      updatedAt: group.updatedAt.toISOString(),
    };
  }

  async function revokeOne(dispatch: Dispatch): Promise<Dispatch> {
    const revoked = await prisma.dispatch.update({ where: { id: dispatch.id }, data: { revokedAt: new Date() } });
    deps.events?.emit(dispatch.tenantId, 'dispatch.revoked', {
      dispatchId: revoked.id,
      lessonId: revoked.lessonId,
      chapterId: revoked.chapterId,
      topicId: revoked.topicId,
    });
    return revoked;
  }

  /**
   * The files of each lesson's course for a package that embeds them: the
   * current release, minus its manifest, in a `content/<courseId>/` folder.
   */
  async function embeddedContent(lessons: Array<{ id: string; courseId: string }>): Promise<WrapperContent> {
    if (!deps.storage) throw new Error('Dispatch service has no storage to embed content from');
    const files: ZipFile[] = [];
    const launch: Record<string, string> = {};
    const launchByCourse = new Map<string, string>();
    let bytes = 0;
    for (const lesson of lessons) {
      let path = launchByCourse.get(lesson.courseId);
      if (!path) {
        const { currentVersion: release } = await prisma.course.findUniqueOrThrow({
          where: { id: lesson.courseId },
          select: { currentVersion: { select: { storageKey: true, launchUrl: true, files: true } } },
        });
        if (!release || !Array.isArray(release.files)) {
          throw new DispatchError(
            409,
            'content_not_embeddable',
            "The course's release has no file list to embed; publish a new release of it first",
            { courseId: lesson.courseId },
          );
        }
        const folder = `content/${lesson.courseId}`;
        for (const file of release.files as unknown as VersionFile[]) {
          if (file.path === 'imsmanifest.xml') continue;
          bytes += file.sizeBytes;
          if (bytes > MAX_EMBED_BYTES || files.length >= MAX_EMBED_FILES) {
            throw new DispatchError(409, 'package_too_large', 'The content is too large to embed in one package', {
              maxBytes: MAX_EMBED_BYTES,
              maxFiles: MAX_EMBED_FILES,
            });
          }
          const stream = await deps.storage.get(`${release.storageKey}/${file.path}`);
          files.push({ path: `${folder}/${file.path}`, data: Buffer.concat(await stream.toArray()) });
        }
        const prefix = `${release.storageKey}/`;
        const href = release.launchUrl.startsWith(prefix) ? release.launchUrl.slice(prefix.length) : release.launchUrl;
        path = `${folder}/${href}`;
        launchByCourse.set(lesson.courseId, path);
      }
      launch[lesson.id] = path;
    }
    return { files, launch };
  }

  async function registrations(dispatchId: string): Promise<number> {
    const attempts = await prisma.attempt.findMany({ where: { dispatchId }, select: { learnerId: true } });
    return new Set(attempts.map((a) => a.learnerId)).size;
  }

  async function view(dispatch: Dispatch): Promise<DispatchView> {
    return toView(dispatch, await registrations(dispatch.id));
  }

  return {
    async create(tenantId: string, body: Body): Promise<DispatchView> {
      if (body?.groupId !== undefined && typeof body.groupId !== 'string') {
        throw new DispatchError(400, 'invalid_request', 'groupId must be a string');
      }
      const lessonId = typeof body?.lessonId === 'string' ? body.lessonId : '';
      const chapterId = typeof body?.chapterId === 'string' ? body.chapterId : '';
      const topicId = typeof body?.topicId === 'string' ? body.topicId : '';
      if (chapterId && (lessonId || topicId)) {
        throw new DispatchError(400, 'invalid_request', 'A chapter dispatch takes no lessonId or topicId');
      }
      if (topicId && lessonId) {
        throw new DispatchError(400, 'invalid_request', 'A topic dispatch takes no lessonId');
      }
      if (!topicId && !chapterId && !lessonId && !body?.groupId) {
        throw new DispatchError(400, 'invalid_request', 'lessonId, chapterId or topicId is required');
      }
      const allowedDomains = readAllowedDomains(body?.allowedDomains ?? []);
      const maxRegistrations = readMaxRegistrations(body?.maxRegistrations);
      const expiresAt = readExpiresAt(body?.expiresAt);

      // A dispatch in a group defaults to, and must be of, the group's lesson, chapter or topic.
      const group = body?.groupId ? await findGroup(tenantId, body.groupId) : null;
      if (group && lessonId && lessonId !== group.lessonId) {
        throw new DispatchError(400, 'invalid_request', "lessonId must be the dispatch group's lesson");
      }
      if (group && chapterId && chapterId !== group.chapterId) {
        throw new DispatchError(400, 'invalid_request', "chapterId must be the dispatch group's chapter");
      }
      if (group && topicId && topicId !== group.topicId) {
        throw new DispatchError(400, 'invalid_request', "topicId must be the dispatch group's topic");
      }

      let target: Pick<Dispatch, 'lessonId' | 'chapterId' | 'topicId'>;
      if (chapterId || group?.chapterId) {
        const chapter = await prisma.chapter.findFirst({
          where: { id: chapterId || group!.chapterId!, tenantId },
          select: { id: true },
        });
        if (!chapter) throw new DispatchError(404, 'chapter_not_found', 'Chapter not found');
        target = { lessonId: null, chapterId: chapter.id, topicId: null };
      } else if (topicId || group?.topicId) {
        const topic = await prisma.topic.findFirst({
          where: { id: topicId || group!.topicId!, tenantId },
          select: { id: true },
        });
        if (!topic) throw new DispatchError(404, 'topic_not_found', 'Topic not found');
        target = { lessonId: null, chapterId: null, topicId: topic.id };
      } else {
        const lesson = await prisma.lesson.findFirst({
          where: { id: lessonId || group!.lessonId!, tenantId },
          select: { id: true },
        });
        if (!lesson) throw new DispatchError(404, 'lesson_not_found', 'Lesson not found');
        target = { lessonId: lesson.id, chapterId: null, topicId: null };
      }

      const created = await prisma.dispatch.create({
        data: {
          tenantId,
          ...target,
          groupId: group?.id ?? null,
          key: newKey(),
          allowedDomains,
          maxRegistrations,
          expiresAt,
        },
      });
      const result = toView(created, 0);
      deps.events?.emit(tenantId, 'dispatch.created', {
        dispatchId: result.id,
        lessonId: result.lessonId,
        chapterId: result.chapterId,
        topicId: result.topicId,
      });
      return result;
    },

    async list(
      tenantId: string,
      query: {
        lessonId?: string | undefined;
        chapterId?: string | undefined;
        topicId?: string | undefined;
        groupId?: string | undefined;
      },
    ): Promise<{ data: DispatchView[] }> {
      const dispatches = await prisma.dispatch.findMany({
        where: {
          tenantId,
          ...(query.lessonId ? { lessonId: query.lessonId } : {}),
          ...(query.chapterId ? { chapterId: query.chapterId } : {}),
          ...(query.topicId ? { topicId: query.topicId } : {}),
          ...(query.groupId ? { groupId: query.groupId } : {}),
        },
        orderBy: { createdAt: 'desc' },
      });
      return { data: await Promise.all(dispatches.map(view)) };
    },

    async get(tenantId: string, id: string): Promise<DispatchView> {
      return view(await find(tenantId, id));
    },

    async update(tenantId: string, id: string, body: Body): Promise<DispatchView> {
      const dispatch = await find(tenantId, id);
      if (dispatch.revokedAt) throw new DispatchError(409, 'dispatch_revoked', 'A revoked dispatch cannot be changed');
      const data: Partial<Pick<Dispatch, 'enabled' | 'allowedDomains' | 'maxRegistrations' | 'expiresAt' | 'key'>> = {};
      const enabled = readBoolean(body?.enabled, 'enabled');
      if (enabled !== undefined) data.enabled = enabled;
      if (body?.allowedDomains !== undefined) data.allowedDomains = readAllowedDomains(body.allowedDomains);
      if (body?.maxRegistrations !== undefined) data.maxRegistrations = readMaxRegistrations(body.maxRegistrations);
      if (body?.expiresAt !== undefined) data.expiresAt = readExpiresAt(body.expiresAt);
      if (readBoolean(body?.rotateKey, 'rotateKey')) data.key = newKey();
      return view(await prisma.dispatch.update({ where: { id: dispatch.id }, data }));
    },

    async revoke(tenantId: string, id: string): Promise<DispatchView> {
      const dispatch = await find(tenantId, id);
      return view(dispatch.revokedAt ? dispatch : await revokeOne(dispatch));
    },

    async createGroup(tenantId: string, body: Body): Promise<DispatchGroupView> {
      const lessonId = typeof body?.lessonId === 'string' ? body.lessonId : '';
      const chapterId = typeof body?.chapterId === 'string' ? body.chapterId : '';
      const topicId = typeof body?.topicId === 'string' ? body.topicId : '';
      if ([lessonId, chapterId, topicId].filter(Boolean).length !== 1) {
        throw new DispatchError(400, 'invalid_request', 'Exactly one of lessonId, chapterId and topicId is required');
      }
      const name = readName(body?.name);
      if (topicId) {
        const topic = await prisma.topic.findFirst({ where: { id: topicId, tenantId }, select: { id: true } });
        if (!topic) throw new DispatchError(404, 'topic_not_found', 'Topic not found');
        return groupView(
          await prisma.dispatchGroup.create({
            data: { tenantId, lessonId: null, chapterId: null, topicId: topic.id, name },
          }),
        );
      }
      if (chapterId) {
        const chapter = await prisma.chapter.findFirst({ where: { id: chapterId, tenantId }, select: { id: true } });
        if (!chapter) throw new DispatchError(404, 'chapter_not_found', 'Chapter not found');
        return groupView(
          await prisma.dispatchGroup.create({
            data: { tenantId, lessonId: null, chapterId: chapter.id, topicId: null, name },
          }),
        );
      }
      const lesson = await prisma.lesson.findFirst({ where: { id: lessonId, tenantId }, select: { id: true } });
      if (!lesson) throw new DispatchError(404, 'lesson_not_found', 'Lesson not found');
      return groupView(
        await prisma.dispatchGroup.create({
          data: { tenantId, lessonId: lesson.id, chapterId: null, topicId: null, name },
        }),
      );
    },

    async listGroups(
      tenantId: string,
      query: { lessonId?: string | undefined; chapterId?: string | undefined; topicId?: string | undefined },
    ): Promise<{ data: DispatchGroupView[] }> {
      const groups = await prisma.dispatchGroup.findMany({
        where: {
          tenantId,
          ...(query.lessonId ? { lessonId: query.lessonId } : {}),
          ...(query.chapterId ? { chapterId: query.chapterId } : {}),
          ...(query.topicId ? { topicId: query.topicId } : {}),
        },
        orderBy: { createdAt: 'desc' },
      });
      return { data: await Promise.all(groups.map(groupView)) };
    },

    async getGroup(tenantId: string, id: string): Promise<DispatchGroupView> {
      return groupView(await findGroup(tenantId, id));
    },

    /** Rename the group, and enable, disable or re-key every dispatch in it that isn't revoked. */
    async updateGroup(tenantId: string, id: string, body: Body): Promise<DispatchGroupView> {
      const group = await findGroup(tenantId, id);
      const name = body?.name === undefined ? undefined : readName(body.name);
      const enabled = readBoolean(body?.enabled, 'enabled');
      const rotateKeys = readBoolean(body?.rotateKeys, 'rotateKeys');

      if (enabled !== undefined || rotateKeys) {
        const members = await prisma.dispatch.findMany({ where: { groupId: group.id, revokedAt: null } });
        for (const dispatch of members) {
          await prisma.dispatch.update({
            where: { id: dispatch.id },
            data: { ...(enabled !== undefined ? { enabled } : {}), ...(rotateKeys ? { key: newKey() } : {}) },
          });
        }
      }
      return groupView(
        name === undefined ? group : await prisma.dispatchGroup.update({ where: { id: group.id }, data: { name } }),
      );
    },

    /** Revoke every dispatch in the group. The group stays, and new dispatches can still be added to it. */
    async revokeGroup(tenantId: string, id: string): Promise<DispatchGroupView> {
      const group = await findGroup(tenantId, id);
      const members = await prisma.dispatch.findMany({ where: { groupId: group.id, revokedAt: null } });
      for (const dispatch of members) await revokeOne(dispatch);
      return groupView(group);
    },

    /**
     * The package to upload to the external LMS, pointing launches at `apiBase`.
     * With `embed` it carries the lessons' course content instead of streaming
     * it from the engine.
     */
    async download(
      tenantId: string,
      id: string,
      apiBase: string,
      embed = false,
    ): Promise<{ filename: string; body: Buffer }> {
      const dispatch = await find(tenantId, id);
      if (dispatch.revokedAt) {
        throw new DispatchError(409, 'dispatch_revoked', 'A revoked dispatch cannot be downloaded');
      }
      const wrapper = { dispatchId: dispatch.id, key: dispatch.key, apiBase };
      if (dispatch.lessonId) {
        const lesson = await prisma.lesson.findUniqueOrThrow({
          where: { id: dispatch.lessonId },
          select: { id: true, title: true, courseId: true, course: { select: { scormVersion: true } } },
        });
        return {
          filename: `dispatch-${dispatch.id}.zip`,
          body: buildWrapperPackage({
            ...wrapper,
            title: lesson.title,
            version: SPEC_VERSION[lesson.course.scormVersion] ?? 'SCORM_1_2',
            content: embed ? await embeddedContent([lesson]) : undefined,
          }),
        };
      }

      const chapterSelect = {
        title: true,
        lessons: {
          orderBy: { position: 'asc' },
          select: { id: true, title: true, courseId: true, course: { select: { scormVersion: true } } },
        },
      } as const;
      // A chapter dispatch is packaged like a topic holding just that chapter.
      const kind = dispatch.chapterId ? 'chapter' : 'topic';
      const source = dispatch.chapterId
        ? await prisma.chapter
            .findUniqueOrThrow({ where: { id: dispatch.chapterId }, select: chapterSelect })
            .then((chapter) => ({ title: chapter.title, chapters: [chapter] }))
        : await prisma.topic.findUniqueOrThrow({
            where: { id: dispatch.topicId! },
            select: { title: true, chapters: { orderBy: { position: 'asc' }, select: chapterSelect } },
          });
      const chapters = source.chapters.filter((c) => c.lessons.length > 0);
      if (chapters.length === 0) {
        throw new DispatchError(409, `${kind}_empty`, `A ${kind} without lessons cannot be downloaded`);
      }
      // The loader speaks one SCORM version to the LMS, so every lesson has to share it.
      const versions = new Set(
        chapters.flatMap((c) => c.lessons.map((l) => SPEC_VERSION[l.course.scormVersion] ?? 'SCORM_1_2')),
      );
      if (versions.size > 1) {
        throw new DispatchError(409, 'mixed_scorm_versions', `The ${kind}'s lessons use different SCORM versions`, {
          versions: [...versions].sort(),
        });
      }
      return {
        filename: `dispatch-${dispatch.id}.zip`,
        body: buildWrapperPackage({
          ...wrapper,
          title: source.title,
          version: [...versions][0]!,
          chapters: chapters.map((c) => ({ title: c.title, lessons: c.lessons.map(({ id, title }) => ({ id, title })) })),
          content: embed ? await embeddedContent(chapters.flatMap((c) => c.lessons)) : undefined,
        }),
      };
    },

    /**
     * Start or resume an attempt for a learner of the external LMS. `portal` is
     * the hostname the package was launched from (null when the browser didn't
     * say).
     */
    async launch(id: string, body: Body, portal: string | null): Promise<DispatchLaunch> {
      const dispatch = await prisma.dispatch.findUnique({ where: { id } });
      if (!dispatch) throw new DispatchError(404, 'dispatch_not_found', 'Dispatch not found');
      if (typeof body?.key !== 'string' || !sameKey(body.key, dispatch.key)) {
        throw new DispatchError(401, 'unauthorized', 'Invalid dispatch key');
      }
      const status = statusOf(dispatch, new Date());
      if (status !== 'active') throw inactive(dispatch.id, status);
      if (!domainAllowed(dispatch.allowedDomains, portal)) {
        throw new DispatchError(403, 'domain_not_allowed', 'This dispatch cannot be launched from this site', {
          dispatchId: dispatch.id,
          portal,
        });
      }
      const learnerId = typeof body.learnerId === 'string' ? body.learnerId.trim() : '';
      if (!learnerId || learnerId.length > MAX_LEARNER_ID) {
        throw new DispatchError(400, 'invalid_request', `learnerId must be 1–${MAX_LEARNER_ID} characters`);
      }
      const learnerName = typeof body.learnerName === 'string' && body.learnerName ? body.learnerName : undefined;

      // Learner ids are only unique within the external LMS, so each dispatch
      // gets its own learners.
      const externalId = `${dispatch.id}:${learnerId}`;
      if (dispatch.maxRegistrations !== null) {
        const known = await prisma.learner.findFirst({
          where: { tenantId: dispatch.tenantId, externalId },
          select: { id: true },
        });
        if (!known && (await registrations(dispatch.id)) >= dispatch.maxRegistrations) {
          throw new DispatchError(403, 'registration_limit_reached', 'This dispatch has no registrations left', {
            dispatchId: dispatch.id,
            maxRegistrations: dispatch.maxRegistrations,
          });
        }
      }

      // A topic or chapter dispatch's SCOs name the lesson they launch.
      if (!dispatch.lessonId && (typeof body.lessonId !== 'string' || !body.lessonId)) {
        throw new DispatchError(
          400,
          'invalid_request',
          `lessonId is required to launch a ${dispatch.chapterId ? 'chapter' : 'topic'} dispatch`,
        );
      }
      const lesson = await prisma.lesson.findFirst({
        where: { id: dispatch.lessonId ?? (body.lessonId as string), tenantId: dispatch.tenantId },
        select: { id: true, courseId: true, chapterId: true, chapter: { select: { topicId: true } } },
      });
      if (
        !lesson ||
        (dispatch.topicId && lesson.chapter.topicId !== dispatch.topicId) ||
        (dispatch.chapterId && lesson.chapterId !== dispatch.chapterId)
      ) {
        throw new DispatchError(404, 'lesson_not_found', 'Lesson not found in this dispatch');
      }
      const lessonId = lesson.id;
      const started = await startOrResumeAttempt(
        {
          tenantId: dispatch.tenantId,
          courseId: lesson.courseId,
          learnerExternalId: externalId,
          learnerName,
          dispatchId: dispatch.id,
          portal,
          events: deps.events,
        },
        prisma,
      );
      deps.events?.emit(dispatch.tenantId, 'dispatch.launched', {
        dispatchId: dispatch.id,
        lessonId,
        chapterId: dispatch.chapterId,
        topicId: dispatch.topicId,
        attemptId: started.attemptId,
        learnerId,
        portal,
        resumed: started.resumed,
      });
      return { tenantId: dispatch.tenantId, dispatchId: dispatch.id, started };
    },

    /** Runtime calls on a dispatched attempt stop once its dispatch is no longer active. */
    async checkAttempt(tenantId: string, attemptId: string): Promise<void> {
      const attempt = await prisma.attempt.findFirst({
        where: { id: attemptId, tenantId },
        select: { dispatch: true },
      });
      if (!attempt?.dispatch) return;
      const status = statusOf(attempt.dispatch, new Date());
      if (status !== 'active') throw inactive(attempt.dispatch.id, status);
    },
  };
}

export type DispatchService = ReturnType<typeof createDispatchService>;

function statusOf(dispatch: Dispatch, now: Date): DispatchStatus {
  if (dispatch.revokedAt) return 'revoked';
  if (!dispatch.enabled) return 'disabled';
  return dispatch.expiresAt && dispatch.expiresAt <= now ? 'expired' : 'active';
}

function inactive(dispatchId: string, status: DispatchStatus): DispatchError {
  return new DispatchError(403, 'dispatch_inactive', `This dispatch is ${status}`, { dispatchId, status });
}

function domainAllowed(allowed: string[], portal: string | null): boolean {
  if (allowed.length === 0) return true;
  return portal !== null && allowed.some((domain) => portal === domain || portal.endsWith(`.${domain}`));
}

function newKey(): string {
  return `dk_${randomBytes(24).toString('base64url')}`;
}

function sameKey(given: string, expected: string): boolean {
  const digest = (key: string) => createHash('sha256').update(key).digest();
  return timingSafeEqual(digest(given), digest(expected));
}

function readAllowedDomains(value: unknown): string[] {
  if (!Array.isArray(value) || value.length > MAX_DOMAINS) {
    throw new DispatchError(400, 'invalid_request', `allowedDomains must be an array of at most ${MAX_DOMAINS} hostnames`);
  }
  const domains = value.map((d) => (typeof d === 'string' ? d.trim().toLowerCase() : ''));
  const bad = domains.find((d) => !HOSTNAME.test(d) || d.length > 253);
  if (bad !== undefined) {
    throw new DispatchError(400, 'invalid_request', `allowedDomains: "${bad}" is not a hostname`);
  }
  return [...new Set(domains)];
}

function readBoolean(value: unknown, field: string): boolean | undefined {
  if (value === undefined || typeof value === 'boolean') return value;
  throw new DispatchError(400, 'invalid_request', `${field} must be a boolean`);
}

function readName(value: unknown): string {
  const name = typeof value === 'string' ? value.trim() : '';
  if (!name || name.length > MAX_NAME) {
    throw new DispatchError(400, 'invalid_request', `name must be 1–${MAX_NAME} characters`);
  }
  return name;
}

function readMaxRegistrations(value: unknown): number | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) {
    throw new DispatchError(400, 'invalid_request', 'maxRegistrations must be a positive integer or null');
  }
  return value;
}

function readExpiresAt(value: unknown): Date | null {
  if (value === undefined || value === null) return null;
  const date = typeof value === 'string' ? new Date(value) : null;
  if (!date || Number.isNaN(date.getTime()) || date <= new Date()) {
    throw new DispatchError(400, 'invalid_request', 'expiresAt must be a future ISO 8601 date-time or null');
  }
  return date;
}

function toView(dispatch: Dispatch, registrations: number): DispatchView {
  return {
    id: dispatch.id,
    lessonId: dispatch.lessonId,
    chapterId: dispatch.chapterId,
    topicId: dispatch.topicId,
    groupId: dispatch.groupId,
    key: dispatch.key,
    status: statusOf(dispatch, new Date()),
    enabled: dispatch.enabled,
    allowedDomains: dispatch.allowedDomains,
    maxRegistrations: dispatch.maxRegistrations,
    registrations,
    expiresAt: dispatch.expiresAt?.toISOString() ?? null,
    revokedAt: dispatch.revokedAt?.toISOString() ?? null,
    createdAt: dispatch.createdAt.toISOString(),
    updatedAt: dispatch.updatedAt.toISOString(),
  };
}
