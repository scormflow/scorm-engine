/**
 * Push a whole dataset into the engine's storage (the S3 / R2 / MinIO bucket
 * when `STORAGE_DRIVER=s3`) as part files a warehouse can load by prefix:
 * Snowflake external stages, Redshift `COPY … FROM 's3://…/'`, BigQuery Data
 * Transfer from S3.
 */
import type { PrismaClient } from '../db/client.js';
import { tenantKey } from '../storage/scoped.js';
import type { StorageAdapter } from '../storage/types.js';
import { toParquet } from './parquet.js';
import { MAX_EXPORT_LIMIT, exportDataset, toCsv, toNdjson, type ExportDataset, type ExportPage } from './service.js';

export type ExportFormat = 'ndjson' | 'csv' | 'parquet';

export interface ExportPushOptions {
  format?: ExportFormat | undefined;
  since?: Date | undefined;
  now?: Date | undefined;
}

export interface ExportPushFile {
  key: string;
  rows: number;
  bytes: number;
}

export interface ExportPush {
  dataset: ExportDataset;
  format: ExportFormat;
  since: string | null;
  /** When the run started; pass it as `since` on the next run. */
  runAt: string;
  prefix: string;
  rows: number;
  files: ExportPushFile[];
}

/**
 * Writes `exports/<dataset>/<runAt>/part-00000.<format>`, … under the tenant's
 * prefix, one file per 10 000 rows. A run with no rows writes no files. Each
 * CSV part has its own header row and each Parquet part its own schema.
 */
export async function pushExport(
  tenantId: string,
  dataset: ExportDataset,
  prisma: PrismaClient,
  storage: StorageAdapter,
  options: ExportPushOptions = {},
): Promise<ExportPush> {
  const format = options.format ?? 'ndjson';
  const runAt = options.now ?? new Date();
  const prefix = tenantKey(tenantId, 'exports', dataset, runAt.toISOString().replace(/[:.]/g, '-'));

  const files: ExportPushFile[] = [];
  let cursor: string | undefined;
  do {
    const page = await exportDataset(tenantId, dataset, prisma, { since: options.since, cursor, limit: MAX_EXPORT_LIMIT });
    if (page.rows.length === 0) break;
    const body = encode(format, page);
    const key = `${prefix}/part-${String(files.length).padStart(5, '0')}.${format}`;
    await storage.put(key, body);
    files.push({ key, rows: page.rows.length, bytes: body.length });
    cursor = page.nextCursor ?? undefined;
  } while (cursor);

  return {
    dataset,
    format,
    since: options.since?.toISOString() ?? null,
    runAt: runAt.toISOString(),
    prefix,
    rows: files.reduce((sum, f) => sum + f.rows, 0),
    files,
  };
}

function encode(format: ExportFormat, page: ExportPage): Buffer {
  if (format === 'parquet') return toParquet(page.columns, page.rows);
  return Buffer.from(format === 'csv' ? toCsv(page.columns, page.rows) : toNdjson(page.rows));
}
