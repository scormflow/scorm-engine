import type { PrismaClient } from '../db/client.js';
import type { EventSink } from '../webhooks/events.js';

/**
 * Per-tenant usage quotas, the metering side of running the engine as a
 * multi-tenant SaaS.
 *
 * Limits are the operator's `QUOTA_*` defaults, overridden per tenant by
 * `limitsFor` (typically read from the tenant's billing plan). Usage is counted
 * from the database at check time, so nothing has to be kept in sync: deleting
 * a course frees its slot and its storage straight away.
 *
 * cmi5 counts alongside SCORM: a cmi5 course is a course, a cmi5 registration
 * an attempt, and each distinct cmi5 actor a learner. cmi5 actors and SCORM
 * learners are identified differently, so one person using both counts twice.
 *
 * Checks run before the work they guard and are not transactional, so two
 * concurrent requests can both take the last free slot.
 */

export const QUOTA_RESOURCES = ['courses', 'learners', 'attemptsPerMonth', 'storageBytes'] as const;

export type QuotaResource = (typeof QUOTA_RESOURCES)[number];

/** A limit per resource. Missing or 0 means unlimited. */
export type QuotaLimits = Partial<Record<QuotaResource, number>>;

export type QuotaLimitsResolver = (
  tenantId: string,
) => QuotaLimits | undefined | Promise<QuotaLimits | undefined>;

export class QuotaExceededError extends Error {
  readonly status = 403;
  readonly code = 'quota_exceeded';

  constructor(
    public readonly resource: QuotaResource,
    public readonly limit: number,
    public readonly used: number,
    public readonly requested: number,
  ) {
    super(
      resource === 'storageBytes'
        ? `Storage quota exceeded: ${used} of ${limit} bytes used, this upload needs ${requested} more`
        : `Quota for ${resource} reached (${used} of ${limit})`,
    );
    this.name = 'QuotaExceededError';
  }

  get details(): Record<string, unknown> {
    return { resource: this.resource, limit: this.limit, used: this.used, requested: this.requested };
  }
}

export interface TenantQuotasOptions {
  prisma: PrismaClient;
  /** Limits for every tenant `limitsFor` does not override. */
  defaults: QuotaLimits;
  /** Per-tenant limits, merged over `defaults` resource by resource. */
  limitsFor?: QuotaLimitsResolver | undefined;
  /** Fraction of a quota at which `tenant.quota.alert` fires with level `threshold`. */
  alertThreshold: number;
  events?: EventSink | undefined;
  now?: () => Date;
}

export interface QuotaUsage {
  used: number;
  /** Null when the resource is unlimited. */
  limit: number | null;
}

export interface TenantUsage {
  /** The calendar month (UTC) `attemptsPerMonth` counts. */
  period: { start: string; end: string };
  quotas: Record<QuotaResource, QuotaUsage>;
}

export class TenantQuotas {
  private readonly now: () => Date;

  constructor(private readonly options: TenantQuotasOptions) {
    this.now = options.now ?? (() => new Date());
  }

  /** Whether any tenant can hit a quota at all. */
  get enabled(): boolean {
    return this.options.limitsFor !== undefined || Object.values(this.options.defaults).some((v) => v && v > 0);
  }

  async limits(tenantId: string): Promise<QuotaLimits> {
    return { ...this.options.defaults, ...(await this.options.limitsFor?.(tenantId)) };
  }

  async usage(tenantId: string): Promise<TenantUsage> {
    const limits = await this.limits(tenantId);
    const { start, end } = monthBounds(this.now());
    const quotas = {} as Record<QuotaResource, QuotaUsage>;
    for (const resource of QUOTA_RESOURCES) {
      const limit = limits[resource];
      quotas[resource] = { used: await this.used(tenantId, resource), limit: limit && limit > 0 ? limit : null };
    }
    return { period: { start: start.toISOString(), end: end.toISOString() }, quotas };
  }

  /**
   * Check that `amount` more of `resource` fits the tenant's quota, throwing
   * {@link QuotaExceededError} when it does not. Nothing is recorded: the
   * caller's own write is what the next check counts.
   */
  async reserve(tenantId: string, resource: QuotaResource, amount = 1): Promise<void> {
    const limit = (await this.limits(tenantId))[resource];
    if (!limit || limit <= 0) return;
    const used = await this.used(tenantId, resource);
    if (used + amount > limit) throw new QuotaExceededError(resource, limit, used, amount);
    this.maybeAlert(tenantId, resource, limit, used, used + amount);
  }

  private async used(tenantId: string, resource: QuotaResource): Promise<number> {
    const { prisma } = this.options;
    switch (resource) {
      case 'courses': {
        const [scorm, cmi5] = await Promise.all([
          prisma.course.count({ where: { tenantId } }),
          prisma.cmi5Course.count({ where: { tenantId } }),
        ]);
        return scorm + cmi5;
      }
      case 'learners': {
        const [scorm, cmi5Actors] = await Promise.all([
          prisma.learner.count({ where: { tenantId } }),
          prisma.cmi5Registration.findMany({ where: { tenantId }, distinct: ['actorIfi'], select: { actorIfi: true } }),
        ]);
        return scorm + cmi5Actors.length;
      }
      case 'attemptsPerMonth': {
        const start = monthBounds(this.now()).start;
        const [scorm, cmi5] = await Promise.all([
          prisma.attempt.count({ where: { tenantId, startedAt: { gte: start } } }),
          prisma.cmi5Registration.count({ where: { tenantId, createdAt: { gte: start } } }),
        ]);
        return scorm + cmi5;
      }
      case 'storageBytes': {
        // Every release keeps its own copy of the package, so storage is the sum over releases.
        const [releases, cmi5] = await Promise.all([
          prisma.courseVersion.aggregate({ where: { tenantId }, _sum: { sizeBytes: true } }),
          prisma.cmi5Course.aggregate({ where: { tenantId }, _sum: { sizeBytes: true } }),
        ]);
        return Number(releases._sum.sizeBytes ?? 0) + Number(cmi5._sum.sizeBytes ?? 0);
      }
    }
  }

  /** Publish `tenant.quota.alert` when this reservation crossed the alert threshold or filled the quota. */
  private maybeAlert(tenantId: string, resource: QuotaResource, limit: number, before: number, after: number): void {
    const { events, alertThreshold } = this.options;
    if (!events) return;
    const threshold = limit * alertThreshold;
    const level = before < limit && after >= limit ? 'exhausted' : before < threshold && after >= threshold ? 'threshold' : null;
    if (!level) return;
    events.emit(tenantId, 'tenant.quota.alert', { level, resource, used: after, limit, alertThreshold });
  }
}

function monthBounds(now: Date): { start: Date; end: Date } {
  return {
    start: new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)),
    end: new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1)),
  };
}
