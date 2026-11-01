import type { FastifyInstance, FastifyPluginAsync } from 'fastify';

import type { PrismaClient } from '../../db/client.js';
import { createEntitlementService, EntitlementError } from '../../entitlements/index.js';
import { TopicError } from '../../topics/index.js';
import type { EventSink } from '../../webhooks/events.js';

export interface EntitlementRouteDeps {
  prisma: PrismaClient;
  events?: EventSink | undefined;
}

type Body = Record<string, unknown> | undefined;

/**
 * Commerce-agnostic access to paid lessons: the host grants and revokes
 * entitlements, and asks which lessons a learner may open.
 */
export function entitlementRoutes(deps: EntitlementRouteDeps): FastifyPluginAsync {
  const entitlements = createEntitlementService(deps);

  return async function (app: FastifyInstance): Promise<void> {
    app.setErrorHandler((err, _req, reply) => {
      if (err instanceof EntitlementError || err instanceof TopicError) {
        return reply.code(err.status).send({ code: err.code, message: err.message });
      }
      return reply.send(err);
    });

    const auth = { preHandler: app.requireApiKey };

    app.post<{ Body: Body }>('/entitlements', auth, async (req, reply) => {
      reply.code(201);
      return entitlements.grant(req.tenantId, req.body);
    });

    app.post<{ Body: Body }>('/entitlements/check', auth, async (req) => entitlements.check(req.tenantId, req.body));

    app.get<{ Querystring: { learnerId?: string; topicId?: string; status?: string } }>(
      '/entitlements',
      auth,
      async (req) => entitlements.listForLearner(req.tenantId, req.query),
    );

    app.delete<{ Params: { id: string } }>('/entitlements/:id', auth, async (req) =>
      entitlements.revoke(req.tenantId, req.params.id),
    );

    app.get<{ Params: { id: string }; Querystring: { learnerId?: string } }>(
      '/topics/:id/outline',
      auth,
      async (req) => entitlements.outline(req.tenantId, req.params.id, req.query.learnerId || undefined),
    );
  };
}
