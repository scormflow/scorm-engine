import type { FastifyInstance, FastifyPluginAsync, FastifyRequest } from 'fastify';

import type { PrismaClient } from '../../db/client.js';
import type { TincanActivity } from '../../parser/tincan.js';
import type { StorageAdapter } from '../../storage/types.js';
import { importTincanCourse, TincanError } from '../../tincan/index.js';

export interface TincanRouteDeps {
  prisma: PrismaClient;
  storage: StorageAdapter;
}

/**
 * xAPI (Tin Can) package hosting, mounted under `/tincan`: import, list and
 * remove packages that carry a `tincan.xml` instead of an `imsmanifest.xml`.
 * Uploads are checked with `POST /courses/validate?accept=any`.
 */
export function tincanRoutes(deps: TincanRouteDeps): FastifyPluginAsync {
  const { prisma, storage } = deps;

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
  };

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
