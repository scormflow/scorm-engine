import type { FastifyInstance, FastifyPluginAsync } from 'fastify';

import { AttestationError, type AttestationService } from '../../attestations/index.js';

export interface AttestationRouteDeps {
  attestations: AttestationService;
}

/**
 * Learner attestations.
 *
 *  - `/attempts/:id/attestation` — the learner signs from the player with its
 *    attempt token (header, `?token=` or cookie), or the host signs on their
 *    behalf with the API key;
 *  - `/attestations…` — tenant-scoped review and revocation by API key.
 */
export function attestationRoutes(deps: AttestationRouteDeps): FastifyPluginAsync {
  const { attestations } = deps;

  return async function (app: FastifyInstance): Promise<void> {
    app.setErrorHandler((err, _req, reply) => {
      if (err instanceof AttestationError) {
        return reply.code(err.status).send({ code: err.code, message: err.message });
      }
      return reply.send(err);
    });

    const auth = { preHandler: app.requireApiKey };
    const attemptAuth = { preHandler: app.requireAttemptAccess };

    app.get<{
      Querystring: { learnerId?: string; courseId?: string; status?: string; limit?: string; before?: string };
    }>('/attestations', auth, async (req) =>
      attestations.list({
        tenantId: req.tenantId,
        learnerId: req.query.learnerId,
        courseId: req.query.courseId,
        status: req.query.status,
        limit: req.query.limit ? Number(req.query.limit) || undefined : undefined,
        before: req.query.before,
      }),
    );

    app.get<{ Params: { id: string } }>('/attestations/:id', auth, async (req) =>
      attestations.get(req.tenantId, req.params.id),
    );

    app.post<{ Params: { id: string }; Body: { reason?: string } }>(
      '/attestations/:id/revoke',
      { ...auth, config: { audit: 'attestation.revoke' } },
      async (req, reply) => {
        const reason = req.body?.reason;
        if (reason !== undefined && (typeof reason !== 'string' || reason.length > 500)) {
          return reply
            .code(400)
            .send({ code: 'invalid_request', message: 'reason must be a string of at most 500 characters' });
        }
        return attestations.revoke(req.tenantId, req.params.id, reason);
      },
    );

    app.get<{ Params: { id: string } }>('/attempts/:id/attestation', attemptAuth, async (req) =>
      attestations.getForAttempt(req.tenantId, req.params.id),
    );

    app.post<{ Params: { id: string }; Body: { statement?: unknown; signature?: unknown } }>(
      '/attempts/:id/attestation',
      attemptAuth,
      async (req, reply) => {
        const { attestation, created } = await attestations.attest(req.tenantId, req.params.id, {
          statement: req.body?.statement,
          signature: req.body?.signature,
          ip: req.ip,
          userAgent: req.headers['user-agent'],
        });
        reply.code(created ? 201 : 200);
        return attestation;
      },
    );
  };
}
