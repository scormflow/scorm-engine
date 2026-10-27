import type { FastifyInstance, FastifyPluginAsync } from 'fastify';

import { AUDIT_ACTIONS, AuditLogError, type AuditEntryView, type AuditLog } from '../../audit/index.js';
import { csvCell } from './ai.js';

export interface AuditRouteDeps {
  auditLog: AuditLog;
}

type AuditQuery = {
  action?: string;
  resourceId?: string;
  apiKeyId?: string;
  actor?: string;
  outcome?: string;
  since?: string;
  before?: string;
  limit?: string;
  format?: string;
};

const CSV_COLUMNS: Array<keyof AuditEntryView> = [
  'id',
  'createdAt',
  'action',
  'outcome',
  'statusCode',
  'resourceId',
  'apiKeyId',
  'actor',
  'method',
  'path',
  'ip',
  'requestId',
];

/** The tenant's audit trail, mounted at `/audit-log`. Read-only; newest first. */
export function auditRoutes(deps: AuditRouteDeps): FastifyPluginAsync {
  const { auditLog } = deps;

  return async function (app: FastifyInstance): Promise<void> {
    app.setErrorHandler((err, _req, reply) => {
      if (err instanceof AuditLogError) {
        return reply.code(err.status).send({ code: err.code, message: err.message });
      }
      return reply.send(err);
    });

    const auth = { preHandler: app.requireApiKey };

    app.get('/actions', auth, async () => ({ data: [...AUDIT_ACTIONS] }));

    app.get<{ Querystring: AuditQuery }>('/', auth, async (req, reply) => {
      const { format } = req.query;
      if (format !== undefined && format !== 'json' && format !== 'csv') {
        return reply.code(400).send({ code: 'invalid_request', message: 'format must be json or csv' });
      }
      const result = await auditLog.list({
        tenantId: req.tenantId,
        action: req.query.action,
        resourceId: req.query.resourceId,
        apiKeyId: req.query.apiKeyId,
        actor: req.query.actor,
        outcome: req.query.outcome,
        since: req.query.since,
        before: req.query.before,
        limit: req.query.limit ? Number(req.query.limit) || undefined : undefined,
      });
      if (format !== 'csv') return result;
      const lines = [CSV_COLUMNS.join(','), ...result.data.map((e) => CSV_COLUMNS.map((k) => csvCell(e[k])).join(','))];
      return reply
        .type('text/csv; charset=utf-8')
        .header('content-disposition', 'attachment; filename="audit-log.csv"')
        .header('x-next-cursor', result.pagination.nextCursor ?? '')
        .send(`${lines.join('\n')}\n`);
    });
  };
}
