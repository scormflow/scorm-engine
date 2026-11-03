import type { FastifyInstance, FastifyPluginAsync } from 'fastify';

import type { PrismaClient } from '../../db/client.js';
import { createTopicService, TopicError, type TopicCompletionService } from '../../topics/index.js';

export interface TopicRouteDeps {
  prisma: PrismaClient;
  completions: TopicCompletionService;
}

type IdRoute = { Params: { id: string }; Body: Record<string, unknown> | undefined };

/**
 * Course hierarchy authoring: topics hold ordered chapters, chapters hold
 * ordered lessons, and each lesson points at an uploaded course.
 */
export function topicRoutes(deps: TopicRouteDeps): FastifyPluginAsync {
  const topics = createTopicService(deps);

  return async function (app: FastifyInstance): Promise<void> {
    app.setErrorHandler((err, _req, reply) => {
      if (err instanceof TopicError) {
        return reply.code(err.status).send({ code: err.code, message: err.message });
      }
      return reply.send(err);
    });

    const auth = { preHandler: app.requireApiKey };

    app.get('/topics', auth, async (req) => topics.list(req.tenantId));

    app.post<{ Body: Record<string, unknown> | undefined }>('/topics', auth, async (req, reply) => {
      reply.code(201);
      return topics.create(req.tenantId, req.body);
    });

    app.get<IdRoute>('/topics/:id', auth, async (req) => topics.get(req.tenantId, req.params.id));

    app.patch<IdRoute>('/topics/:id', auth, async (req) => topics.update(req.tenantId, req.params.id, req.body));

    app.delete<IdRoute>('/topics/:id', auth, async (req, reply) => {
      await topics.remove(req.tenantId, req.params.id);
      return reply.code(204).send();
    });

    app.get<{ Params: { id: string }; Querystring: { learnerId?: string } }>(
      '/topics/:id/progress',
      auth,
      async (req) => deps.completions.progress(req.tenantId, req.params.id, req.query.learnerId),
    );

    app.post<IdRoute>('/topics/:id/chapters', auth, async (req, reply) => {
      reply.code(201);
      return topics.createChapter(req.tenantId, req.params.id, req.body);
    });

    app.patch<IdRoute>('/chapters/:id', auth, async (req) =>
      topics.updateChapter(req.tenantId, req.params.id, req.body),
    );

    app.delete<IdRoute>('/chapters/:id', auth, async (req, reply) => {
      await topics.removeChapter(req.tenantId, req.params.id);
      return reply.code(204).send();
    });

    app.post<IdRoute>('/chapters/:id/lessons', auth, async (req, reply) => {
      reply.code(201);
      return topics.createLesson(req.tenantId, req.params.id, req.body);
    });

    app.patch<IdRoute>('/lessons/:id', auth, async (req) =>
      topics.updateLesson(req.tenantId, req.params.id, req.body),
    );

    app.delete<IdRoute>('/lessons/:id', auth, async (req, reply) => {
      await topics.removeLesson(req.tenantId, req.params.id);
      return reply.code(204).send();
    });
  };
}
