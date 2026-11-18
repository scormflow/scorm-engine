import type { FastifyInstance, FastifyPluginAsync } from 'fastify';

import type { PrismaClient } from '../../db/client.js';
import type { Env } from '../../config/env.js';
import { createDispatchService, DispatchError } from '../../dispatch/index.js';
import type { StorageAdapter } from '../../storage/types.js';
import type { EventSink } from '../../webhooks/events.js';
import { baseUrl } from '../launch.js';

export interface DispatchRouteDeps {
  prisma: PrismaClient;
  storage: StorageAdapter;
  env: Env;
  events?: EventSink | undefined;
}

type Body = Record<string, unknown> | undefined;

/**
 * SCORM dispatch: admins create and govern dispatches of a lesson, a chapter or
 * a topic (one at a time or a whole group), and download them as packages for a
 * third-party LMS;
 * the package calls the public launch route with its key.
 */
export function dispatchRoutes(deps: DispatchRouteDeps): FastifyPluginAsync {
  const dispatches = createDispatchService(deps);

  return async function (app: FastifyInstance): Promise<void> {
    app.setErrorHandler((err, _req, reply) => {
      if (err instanceof DispatchError) {
        return reply
          .code(err.status)
          .send({ code: err.code, message: err.message, ...(err.details ? { details: err.details } : {}) });
      }
      return reply.send(err);
    });

    const auth = { preHandler: app.requireApiKey };

    app.post<{ Body: Body }>('/dispatches', auth, async (req, reply) => {
      reply.code(201);
      return dispatches.create(req.tenantId, req.body);
    });

    app.get<{ Querystring: { lessonId?: string; chapterId?: string; topicId?: string; groupId?: string } }>(
      '/dispatches',
      auth,
      async (req) => dispatches.list(req.tenantId, req.query),
    );

    app.get<{ Params: { id: string } }>('/dispatches/:id', auth, async (req) =>
      dispatches.get(req.tenantId, req.params.id),
    );

    app.patch<{ Params: { id: string }; Body: Body }>('/dispatches/:id', auth, async (req) =>
      dispatches.update(req.tenantId, req.params.id, req.body),
    );

    app.delete<{ Params: { id: string } }>('/dispatches/:id', auth, async (req) =>
      dispatches.revoke(req.tenantId, req.params.id),
    );

    app.get<{ Params: { id: string }; Querystring: { embed?: string } }>(
      '/dispatches/:id/download',
      auth,
      async (req, reply) => {
        const embed = req.query.embed === '1' || req.query.embed === 'true';
        const { filename, body } = await dispatches.download(req.tenantId, req.params.id, baseUrl(req), embed);
        reply.header('Content-Disposition', `attachment; filename="${filename}"`);
        reply.type('application/zip');
        return body;
      },
    );

    app.post<{ Body: Body }>('/dispatch-groups', auth, async (req, reply) => {
      reply.code(201);
      return dispatches.createGroup(req.tenantId, req.body);
    });

    app.get<{ Querystring: { lessonId?: string; chapterId?: string; topicId?: string } }>(
      '/dispatch-groups',
      auth,
      async (req) => dispatches.listGroups(req.tenantId, req.query),
    );

    app.get<{ Params: { id: string } }>('/dispatch-groups/:id', auth, async (req) =>
      dispatches.getGroup(req.tenantId, req.params.id),
    );

    app.patch<{ Params: { id: string }; Body: Body }>('/dispatch-groups/:id', auth, async (req) =>
      dispatches.updateGroup(req.tenantId, req.params.id, req.body),
    );

    app.delete<{ Params: { id: string } }>('/dispatch-groups/:id', auth, async (req) =>
      dispatches.revokeGroup(req.tenantId, req.params.id),
    );

    // Called by the downloaded package from inside the external LMS; the
    // dispatch key is its only credential.
    app.post<{ Params: { id: string }; Body: Body }>('/dispatches/:id/launch', async (req, reply) => {
      const { tenantId, started } = await dispatches.launch(req.params.id, req.body, portalOf(req.headers));
      const { token, expiresAt } = app.signAttemptToken(started.attemptId, tenantId, deps.env.JWT_ATTEMPT_TTL_SECONDS);
      reply.code(started.resumed ? 200 : 201);
      return {
        attemptId: started.attemptId,
        resumed: started.resumed,
        version: started.version,
        token,
        expiresAt,
        playUrl: `${baseUrl(req)}/play/${encodeURIComponent(started.attemptId)}?token=${encodeURIComponent(token)}&mirror=1`,
      };
    });
  };
}

/** Hostname of the page that launched the package, from `Origin` or else `Referer`. */
function portalOf(headers: Record<string, unknown>): string | null {
  for (const header of ['origin', 'referer']) {
    const value = headers[header];
    if (typeof value !== 'string' || value === 'null') continue;
    try {
      return new URL(value).hostname.toLowerCase();
    } catch {
      // not a URL; try the next header
    }
  }
  return null;
}
