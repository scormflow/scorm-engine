import type { FastifyInstance, FastifyPluginAsync } from 'fastify';

import type { PrismaClient } from '../../db/client.js';
import { createExamService, ExamError } from '../../exams/index.js';
import type { TopicCompletionService } from '../../topics/index.js';
import type { EventSink } from '../../webhooks/events.js';

export interface ExamRouteDeps {
  prisma: PrismaClient;
  events?: EventSink | undefined;
  completions?: TopicCompletionService | undefined;
}

type Body = Record<string, unknown> | undefined;

/** Authoring chapter quizzes and topic final exams, and grading submissions. */
export function examRoutes(deps: ExamRouteDeps): FastifyPluginAsync {
  const exams = createExamService(deps);

  return async function (app: FastifyInstance): Promise<void> {
    app.setErrorHandler((err, _req, reply) => {
      if (err instanceof ExamError) {
        return reply
          .code(err.status)
          .send({ code: err.code, message: err.message, ...(err.details ? { details: err.details } : {}) });
      }
      return reply.send(err);
    });

    const auth = { preHandler: app.requireApiKey };

    app.post<{ Body: Body }>('/exams', auth, async (req, reply) => {
      reply.code(201);
      return exams.create(req.tenantId, req.body);
    });

    app.get<{ Querystring: { topicId?: string } }>('/exams', auth, async (req) =>
      exams.list(req.tenantId, req.query.topicId),
    );

    app.get<{ Params: { id: string }; Querystring: { includeAnswers?: string } }>('/exams/:id', auth, async (req) =>
      exams.get(req.tenantId, req.params.id, req.query.includeAnswers === 'true'),
    );

    app.patch<{ Params: { id: string }; Body: Body }>('/exams/:id', auth, async (req) =>
      exams.update(req.tenantId, req.params.id, req.body),
    );

    app.delete<{ Params: { id: string } }>('/exams/:id', auth, async (req, reply) => {
      await exams.remove(req.tenantId, req.params.id);
      return reply.code(204).send();
    });

    app.post<{ Params: { id: string }; Body: Body }>('/exams/:id/attempts', auth, async (req, reply) => {
      reply.code(201);
      return exams.submit(req.tenantId, req.params.id, req.body);
    });

    app.get<{ Params: { id: string }; Querystring: { learnerId?: string } }>(
      '/exams/:id/attempts',
      auth,
      async (req) => exams.listAttempts(req.tenantId, req.params.id, req.query.learnerId || undefined),
    );
  };
}
