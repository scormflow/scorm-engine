import type { FastifyInstance, FastifyPluginAsync } from 'fastify';

import type { TenantQuotas } from '../../quotas/index.js';

export interface UsageRouteDeps {
  quotas: TenantQuotas;
}

/**
 * `GET /usage` — the calling tenant's usage of each quota-limited resource
 * against its limit, for plan pages and billing reconciliation. Answers even
 * when no quotas are configured (every limit is then null).
 */
export function usageRoutes(deps: UsageRouteDeps): FastifyPluginAsync {
  const { quotas } = deps;

  return async function (app: FastifyInstance): Promise<void> {
    app.get('/usage', { preHandler: app.requireApiKey }, async (req) => quotas.usage(req.tenantId));
  };
}
