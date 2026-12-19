import type { FastifyInstance, FastifyPluginAsync, FastifyRequest } from 'fastify';

import type { Env } from '../../config/env.js';
import type { PrismaClient } from '../../db/client.js';
import type { TincanActivity } from '../../parser/tincan.js';
import { isTenantKey } from '../../storage/scoped.js';
import { type StorageAdapter, StorageNotFoundError } from '../../storage/types.js';
import { signTincanAuthorization, signTincanContentToken, verifyTincanContentToken } from '../../auth/tincan-token.js';
import {
  getActiveTincanLaunch,
  getTincanCourseSummary,
  getTincanRegistration,
  importTincanCourse,
  launchTincanCourse,
  listTincanLaunches,
  listTincanRegistrations,
  listUnstartedTincanRegistrations,
  revokeTincanRegistration,
  TincanError,
} from '../../tincan/index.js';
import { contentTypeFor } from './content.js';

export interface TincanRouteDeps {
  prisma: PrismaClient;
  storage: StorageAdapter;
  env: Env;
}

interface LaunchBody {
  actor?: unknown;
  learnerId?: string;
  learnerName?: string;
  registration?: string;
}

interface ListQuery {
  agent?: string;
  learnerId?: string;
  limit?: string;
}

/**
 * xAPI (Tin Can) package hosting, mounted under `/tincan`: import, list and
 * remove packages that carry a `tincan.xml` instead of an `imsmanifest.xml`,
 * and launch them against the built-in LRS. Uploads are checked with
 * `POST /courses/validate?accept=any`.
 */
export function tincanRoutes(deps: TincanRouteDeps): FastifyPluginAsync {
  const { prisma, storage, env } = deps;

  return async function (app: FastifyInstance): Promise<void> {
    app.setErrorHandler((err, _req, reply) => {
      if (err instanceof TincanError) {
        return reply.code(err.status).send({ code: err.code, message: err.message });
      }
      return reply.send(err);
    });

    const auth = { preHandler: app.requireApiKey };

    app.post('/courses', auth, async (req, reply) => {
      const { buffer, title } = await readUpload(req);
      const id = await importTincanCourse({ tenantId: req.tenantId, buffer, titleOverride: title }, { prisma, storage });
      reply.code(201);
      return serializeCourse(await loadCourse(req.tenantId, id));
    });

    app.get('/courses', auth, async (req) => {
      const courses = await prisma.tincanCourse.findMany({
        where: { tenantId: req.tenantId },
        orderBy: { createdAt: 'desc' },
        take: 50,
      });
      return { data: courses.map(serializeCourse), pagination: { nextCursor: null, hasMore: false } };
    });

    app.get<{ Params: { id: string } }>('/courses/:id', auth, async (req) =>
      serializeCourse(await loadCourse(req.tenantId, req.params.id)),
    );

    app.delete<{ Params: { id: string } }>('/courses/:id', auth, async (req, reply) => {
      const course = await loadCourse(req.tenantId, req.params.id);
      await prisma.tincanCourse.delete({ where: { id: course.id } });
      await storage.delete(course.storageKey).catch((err: unknown) => {
        req.log.warn({ err, storageKey: course.storageKey }, 'storage cleanup failed');
      });
      return reply.code(204).send();
    });

    app.post<{ Params: { id: string }; Body: LaunchBody }>('/courses/:id/launch', auth, async (req) => {
      const body = req.body ?? {};
      const apiBase = baseUrl(req);
      const ttl = env.JWT_ATTEMPT_TTL_SECONDS;
      const tenantId = req.tenantId;

      return launchTincanCourse(
        {
          tenantId,
          courseId: req.params.id,
          actor: resolveActor(body),
          registration: body.registration,
          ttlSeconds: ttl,
          lrsEndpoint: `${apiBase}/xapi/`,
          contentUrlFor: (claims, path) =>
            `${apiBase}/tincan/content/${signTincanContentToken(app, { tenantId, ...claims }, ttl)}/${path}`,
          authorizationFor: (claims) => signTincanAuthorization(app, { tenantId, ...claims }, ttl),
        },
        prisma,
      );
    });

    app.get<{ Params: { id: string }; Querystring: ListQuery }>('/courses/:id/summary', auth, async (req) =>
      getTincanCourseSummary(
        { tenantId: req.tenantId, courseId: req.params.id, actor: listFilter(req.query).actor },
        prisma,
      ),
    );

    app.get<{ Params: { id: string }; Querystring: ListQuery }>('/courses/:id/registrations', auth, async (req) => {
      const { data, hasMore } = await listTincanRegistrations(
        { tenantId: req.tenantId, courseId: req.params.id, ...listFilter(req.query) },
        prisma,
      );
      return { data, pagination: { nextCursor: null, hasMore } };
    });

    app.get<{ Params: { id: string }; Querystring: ListQuery }>(
      '/courses/:id/unstarted-registrations',
      auth,
      async (req) => {
        const { data, hasMore } = await listUnstartedTincanRegistrations(
          { tenantId: req.tenantId, courseId: req.params.id, ...listFilter(req.query) },
          prisma,
        );
        return { data, pagination: { nextCursor: null, hasMore } };
      },
    );

    app.get<{ Params: { id: string; registration: string } }>(
      '/courses/:id/registrations/:registration',
      auth,
      async (req) =>
        getTincanRegistration(
          { tenantId: req.tenantId, courseId: req.params.id, registration: req.params.registration },
          prisma,
        ),
    );

    app.get<{ Params: { id: string; registration: string } }>(
      '/courses/:id/registrations/:registration/launches',
      auth,
      async (req) => ({
        data: await listTincanLaunches(
          { tenantId: req.tenantId, courseId: req.params.id, registration: req.params.registration },
          prisma,
        ),
      }),
    );

    app.post<{ Params: { id: string; registration: string } }>(
      '/courses/:id/registrations/:registration/revoke',
      auth,
      async (req) =>
        revokeTincanRegistration(
          { tenantId: req.tenantId, courseId: req.params.id, registration: req.params.registration },
          prisma,
        ),
    );

    // `/content/<token>/<path>`, as for cmi5.
    app.get<{ Params: { '*': string } }>('/content/*', async (req, reply) => {
      const rest = req.params['*'] ?? '';
      const slash = rest.indexOf('/');
      const token = slash === -1 ? rest : rest.slice(0, slash);
      const relPath = slash === -1 ? '' : rest.slice(slash + 1);
      if (!relPath || relPath.includes('..') || relPath.startsWith('/')) {
        return reply.code(400).send({ code: 'invalid_path', message: 'Invalid content path' });
      }
      const claim = verifyTincanContentToken(app, token);
      if (!claim || !(await getActiveTincanLaunch(claim.tenantId, claim.launchId, prisma))) {
        return reply.code(401).send({ code: 'unauthorized', message: 'Content access denied' });
      }
      const course = await prisma.tincanCourse.findFirst({
        where: { id: claim.courseId, tenantId: claim.tenantId },
        select: { storageKey: true },
      });
      if (!course) {
        return reply.code(404).send({ code: 'course_not_found', message: 'Course not found' });
      }
      if (!isTenantKey(claim.tenantId, course.storageKey)) {
        req.log.error({ storageKey: course.storageKey }, 'course storage key is outside its tenant prefix');
        return reply.code(404).send({ code: 'course_not_found', message: 'Course not found' });
      }
      try {
        const stream = await storage.get(`${course.storageKey}/${relPath}`);
        reply.header('Cache-Control', 'private, max-age=300');
        reply.type(contentTypeFor(relPath));
        return reply.send(stream);
      } catch (err) {
        if (err instanceof StorageNotFoundError) {
          return reply.code(404).send({ code: 'file_not_found', message: 'File not found' });
        }
        throw err;
      }
    });
  };

  function resolveActor(body: LaunchBody): unknown {
    if (body.actor !== undefined) return body.actor;
    if (body.learnerId) {
      return {
        objectType: 'Agent',
        ...(body.learnerName ? { name: body.learnerName } : {}),
        account: { homePage: env.XAPI_AUTHORITY_HOMEPAGE, name: body.learnerId },
      };
    }
    throw new TincanError(400, 'invalid_request', 'actor or learnerId is required');
  }

  function listFilter(query: ListQuery): { actor: unknown; limit: number | undefined } {
    let actor: unknown;
    if (query.agent) {
      try {
        actor = JSON.parse(query.agent);
      } catch {
        throw new TincanError(400, 'invalid_actor', 'agent must be a JSON-encoded xAPI Agent');
      }
    } else if (query.learnerId) {
      actor = resolveActor({ learnerId: query.learnerId });
    }
    return { actor, limit: query.limit ? Number(query.limit) || undefined : undefined };
  }

  async function loadCourse(tenantId: string, id: string) {
    const course = await prisma.tincanCourse.findFirst({ where: { id, tenantId } });
    if (!course) throw new TincanError(404, 'course_not_found', 'Tin Can course not found');
    return course;
  }
}

async function readUpload(req: FastifyRequest): Promise<{ buffer: Buffer; title?: string }> {
  const file = await req.file();
  if (!file) {
    throw new TincanError(400, 'invalid_request', 'Expected a multipart file upload named "file"');
  }
  const buffer = await file.toBuffer();
  const field = file.fields['title'];
  const one = Array.isArray(field) ? field[0] : field;
  const title =
    one && typeof one === 'object' && 'value' in one && typeof one.value === 'string'
      ? one.value
      : undefined;
  return title ? { buffer, title } : { buffer };
}

type CourseRow = Awaited<ReturnType<PrismaClient['tincanCourse']['findFirst']>> & {};

function serializeCourse(course: CourseRow) {
  return {
    id: course.id,
    title: course.title,
    description: course.description,
    launchActivityId: course.launchActivityId,
    launchUrl: course.launchUrl,
    activities: course.activities as unknown as TincanActivity[],
    createdAt: course.createdAt.toISOString(),
    updatedAt: course.updatedAt.toISOString(),
  };
}

function baseUrl(req: FastifyRequest): string {
  const host = req.headers['host'];
  const proto = (req.headers['x-forwarded-proto'] as string | undefined) || req.protocol;
  return `${proto}://${host}/api/v1`;
}
