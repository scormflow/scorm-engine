import type { FastifyPluginAsync, FastifyRequest } from 'fastify';
import fp from 'fastify-plugin';

import type { AuditAction, AuditLog } from '../audit/index.js';

/**
 * Compliance audit trail for administrative routes.
 *
 * A route opts in with `config: { audit: 'course.delete' }`. Once the response
 * has been sent, every request to it that got past API-key auth is recorded —
 * refusals (404, 409, 403 …) included, so the log shows attempts as well as
 * changes. Requests rejected before auth carry no key and are not recorded.
 *
 * Host applications that call the engine on behalf of their own users name
 * the user in `X-Audit-Actor`; the engine stores it as given.
 *
 * Writing the entry happens after the reply, so a failed write is logged and
 * cannot change the response.
 */

export const AUDIT_ACTOR_HEADER = 'x-audit-actor';
const MAX_ACTOR_LENGTH = 200;

declare module 'fastify' {
  interface FastifyContextConfig {
    /** Record requests to this route in the audit log under this action. */
    audit?: AuditAction;
  }
}

export interface AuditTrailPluginOptions {
  auditLog: AuditLog;
}

const auditTrailPlugin: FastifyPluginAsync<AuditTrailPluginOptions> = async (app, opts) => {
  const { auditLog } = opts;
  // Ids of resources created by routes that have none in their path, read off the 201 body.
  const createdIds = new WeakMap<FastifyRequest, string>();

  app.addHook('onSend', async (req, reply, payload) => {
    if (!req.routeOptions.config.audit || reply.statusCode !== 201 || pathId(req)) return payload;
    if (typeof payload === 'string') {
      try {
        const id = (JSON.parse(payload) as { id?: unknown }).id;
        if (typeof id === 'string') createdIds.set(req, id);
      } catch {
        // Not JSON; nothing to read.
      }
    }
    return payload;
  });

  app.addHook('onResponse', async (req, reply) => {
    const action = req.routeOptions.config.audit;
    if (!action || !req.apiKeyId) return;
    try {
      await auditLog.record({
        tenantId: req.tenantId,
        apiKeyId: req.apiKeyId,
        actor: readActor(req),
        action,
        resourceId: pathId(req) ?? createdIds.get(req) ?? null,
        method: req.method,
        path: req.url.split('?')[0]!,
        statusCode: reply.statusCode,
        ip: req.ip || null,
        requestId: req.id,
      });
    } catch (err) {
      req.log.error({ err, action, tenantId: req.tenantId }, 'audit log write failed');
    }
  });
};

/** The first parameter in the route's path (`/courses/:id/versions/:number` → the course id). */
function pathId(req: FastifyRequest): string | undefined {
  const first = Object.values((req.params ?? {}) as Record<string, unknown>)[0];
  return typeof first === 'string' && first !== '' ? first : undefined;
}

function readActor(req: FastifyRequest): string | null {
  const raw = req.headers[AUDIT_ACTOR_HEADER];
  const value = (Array.isArray(raw) ? raw[0] : raw)?.trim();
  return value ? value.slice(0, MAX_ACTOR_LENGTH) : null;
}

export const auditTrail = fp(auditTrailPlugin, {
  name: 'audit-trail',
  dependencies: ['api-key-auth'],
});
