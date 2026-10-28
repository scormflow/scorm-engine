import type { PrismaClient } from '../db/client.js';

/** Every administrative action the engine records, by the route that performs it. */
export const AUDIT_ACTIONS = [
  'course.create',
  'course.delete',
  'course.version.publish',
  'course.version.update',
  'course.rollback',
  'cmi5.course.create',
  'cmi5.course.delete',
  'cmi5.registration.waive',
  'certificate.issue',
  'certificate.revoke',
  'attestation.revoke',
  'webhook.create',
  'webhook.update',
  'webhook.delete',
  'webhook.secret.rotate',
  'webhook.test',
  'webhook.delivery.retry',
  'ai.provider.update',
  'ai.provider.delete',
] as const;

export type AuditAction = (typeof AUDIT_ACTIONS)[number];

export function isAuditAction(value: unknown): value is AuditAction {
  return typeof value === 'string' && (AUDIT_ACTIONS as readonly string[]).includes(value);
}

export class AuditLogError extends Error {
  constructor(
    public readonly status: 400,
    public readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'AuditLogError';
  }
}

export interface AuditEntryInput {
  tenantId: string;
  apiKeyId: string;
  actor: string | null;
  action: AuditAction;
  resourceId: string | null;
  method: string;
  path: string;
  statusCode: number;
  ip: string | null;
  requestId: string | null;
}

export interface AuditEntryView {
  id: string;
  action: string;
  /** `success` for 1xx–3xx responses, `failure` for 4xx/5xx. */
  outcome: 'success' | 'failure';
  statusCode: number;
  resourceId: string | null;
  apiKeyId: string;
  actor: string | null;
  method: string;
  path: string;
  ip: string | null;
  requestId: string | null;
  createdAt: string;
}

export interface AuditListInput {
  tenantId: string;
  action?: string | undefined;
  resourceId?: string | undefined;
  apiKeyId?: string | undefined;
  actor?: string | undefined;
  outcome?: string | undefined;
  since?: string | undefined;
  before?: string | undefined;
  limit?: number | undefined;
}

/**
 * The tenant-scoped trail of administrative requests: course uploads and
 * deletions, releases and rollbacks, certificate issue and revocation, webhook
 * and AI provider changes. Rows are written by the audit hook once the
 * response has gone out and are never edited.
 */
export class AuditLog {
  constructor(private readonly prisma: PrismaClient) {}

  async record(entry: AuditEntryInput): Promise<void> {
    await this.prisma.auditLogEntry.create({ data: entry });
  }

  async list(
    input: AuditListInput,
  ): Promise<{ data: AuditEntryView[]; pagination: { nextCursor: string | null; hasMore: boolean } }> {
    if (input.action !== undefined && !isAuditAction(input.action)) {
      throw new AuditLogError(400, 'invalid_request', `action must be one of ${AUDIT_ACTIONS.join(', ')}`);
    }
    if (input.outcome !== undefined && input.outcome !== 'success' && input.outcome !== 'failure') {
      throw new AuditLogError(400, 'invalid_request', 'outcome must be success or failure');
    }
    const since = parseTimestamp(input.since, 'since');
    const before = parseTimestamp(input.before, 'before');
    const limit = Math.min(Math.max(input.limit ?? 50, 1), 1000);

    const rows = await this.prisma.auditLogEntry.findMany({
      where: {
        tenantId: input.tenantId,
        ...(input.action ? { action: input.action } : {}),
        ...(input.resourceId ? { resourceId: input.resourceId } : {}),
        ...(input.apiKeyId ? { apiKeyId: input.apiKeyId } : {}),
        ...(input.actor ? { actor: input.actor } : {}),
        ...(input.outcome ? { statusCode: input.outcome === 'success' ? { lt: 400 } : { gte: 400 } } : {}),
        ...(since || before
          ? { createdAt: { ...(since ? { gte: since } : {}), ...(before ? { lt: before } : {}) } }
          : {}),
      },
      orderBy: { createdAt: 'desc' },
      take: limit + 1,
    });
    const hasMore = rows.length > limit;
    const page = rows.slice(0, limit).map(serializeEntry);
    return {
      data: page,
      pagination: { nextCursor: hasMore ? page[page.length - 1]!.createdAt : null, hasMore },
    };
  }
}

function parseTimestamp(value: string | undefined, field: string): Date | undefined {
  if (!value) return undefined;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) throw new AuditLogError(400, 'invalid_request', `${field} must be an ISO timestamp`);
  return date;
}

function serializeEntry(row: any): AuditEntryView {
  return {
    id: row.id,
    action: row.action,
    outcome: row.statusCode < 400 ? 'success' : 'failure',
    statusCode: row.statusCode,
    resourceId: row.resourceId ?? null,
    apiKeyId: row.apiKeyId,
    actor: row.actor ?? null,
    method: row.method,
    path: row.path,
    ip: row.ip ?? null,
    requestId: row.requestId ?? null,
    createdAt: new Date(row.createdAt).toISOString(),
  };
}
