import type { FastifyInstance, FastifyPluginAsync } from 'fastify';

import type { PrismaClient } from '../../db/client.js';
import {
  EXPORT_COLUMNS,
  EXPORT_DATASETS,
  MAX_EXPORT_LIMIT,
  exportDataset,
  isExportDataset,
  pushExport,
  toCsv,
  toNdjson,
} from '../../exports/index.js';
import type { StorageAdapter } from '../../storage/types.js';

export interface ExportRouteDeps {
  prisma: PrismaClient;
  storage: StorageAdapter;
}

/** Warehouse exports under `/exports/*`. */
export function exportRoutes(deps: ExportRouteDeps): FastifyPluginAsync {
  const { prisma, storage } = deps;

  return async function (app: FastifyInstance): Promise<void> {
    app.get('/', { preHandler: app.requireApiKey }, async () => ({
      data: EXPORT_DATASETS.map((dataset) => ({ dataset, columns: EXPORT_COLUMNS[dataset] })),
    }));

    app.get<{
      Params: { dataset: string };
      Querystring: { format?: string; since?: string; cursor?: string; limit?: string };
    }>('/:dataset', { preHandler: app.requireApiKey }, async (req, reply) => {
      const { dataset } = req.params;
      const { format = 'ndjson', since, cursor, limit } = req.query;
      if (!isExportDataset(dataset)) {
        return reply.code(404).send({
          code: 'dataset_not_found',
          message: `Unknown dataset; expected one of ${EXPORT_DATASETS.join(', ')}`,
        });
      }
      if (format !== 'ndjson' && format !== 'csv') {
        return reply.code(400).send({ code: 'invalid_request', message: 'format must be ndjson or csv' });
      }
      const parsedSince = since === undefined ? undefined : new Date(since);
      if (parsedSince && Number.isNaN(parsedSince.getTime())) {
        return reply.code(400).send({ code: 'invalid_request', message: 'since must be an ISO timestamp' });
      }
      const parsedLimit = limit === undefined ? undefined : Number(limit);
      if (parsedLimit !== undefined && (!Number.isInteger(parsedLimit) || parsedLimit < 1 || parsedLimit > MAX_EXPORT_LIMIT)) {
        return reply
          .code(400)
          .send({ code: 'invalid_request', message: `limit must be an integer between 1 and ${MAX_EXPORT_LIMIT}` });
      }

      const page = await exportDataset(req.tenantId, dataset, prisma, {
        since: parsedSince,
        cursor: cursor || undefined,
        limit: parsedLimit,
      });
      return reply
        .type(format === 'csv' ? 'text/csv; charset=utf-8' : 'application/x-ndjson; charset=utf-8')
        .header('content-disposition', `attachment; filename="${dataset}.${format}"`)
        .header('x-next-cursor', page.nextCursor ?? '')
        .send(format === 'csv' ? toCsv(page.columns, page.rows) : toNdjson(page.rows));
    });

    app.post<{
      Params: { dataset: string };
      Body: { format?: unknown; since?: unknown } | undefined;
    }>('/:dataset/push', { preHandler: app.requireApiKey }, async (req, reply) => {
      const { dataset } = req.params;
      const { format = 'ndjson', since } = req.body ?? {};
      if (!isExportDataset(dataset)) {
        return reply.code(404).send({
          code: 'dataset_not_found',
          message: `Unknown dataset; expected one of ${EXPORT_DATASETS.join(', ')}`,
        });
      }
      if (format !== 'ndjson' && format !== 'csv' && format !== 'parquet') {
        return reply.code(400).send({ code: 'invalid_request', message: 'format must be ndjson, csv or parquet' });
      }
      const parsedSince = typeof since === 'string' ? new Date(since) : undefined;
      if (since !== undefined && (!parsedSince || Number.isNaN(parsedSince.getTime()))) {
        return reply.code(400).send({ code: 'invalid_request', message: 'since must be an ISO timestamp' });
      }

      reply.code(201);
      return pushExport(req.tenantId, dataset, prisma, storage, { format, since: parsedSince });
    });
  };
}
