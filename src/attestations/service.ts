import type { PrismaClient } from '../db/client.js';
import type { EventSink } from '../webhooks/events.js';
import { isCertificateEligible } from '../certificates/index.js';

/**
 * Learner attestations.
 *
 * After completing an attempt, the learner signs a statement the host
 * application shows them — "I have read and understood the Code of Conduct" —
 * by typing their name. The engine keeps the exact text, the signature, and
 * where it came from. An attempt can be attested once; the record is never
 * edited, only revoked.
 */

export class AttestationError extends Error {
  constructor(
    public readonly status: 400 | 404 | 409,
    public readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'AttestationError';
  }
}

export const MAX_STATEMENT_LENGTH = 5000;
export const MAX_SIGNATURE_LENGTH = 200;
const MAX_USER_AGENT_LENGTH = 500;

type AttestationRow = NonNullable<Awaited<ReturnType<PrismaClient['attestation']['findFirst']>>>;
type AttestationWithLearner = AttestationRow & { learner: { externalId: string } | null };

export interface AttestationView {
  id: string;
  status: 'valid' | 'revoked';
  attemptId: string;
  courseId: string;
  courseVersionId: string | null;
  /** The learner's id in the calling system (as passed to `POST /courses/:id/attempts`). */
  learnerId: string | null;
  statement: string;
  signature: string;
  ip: string | null;
  userAgent: string | null;
  attestedAt: string;
  revokedAt: string | null;
  revokedReason: string | null;
}

export interface AttestInput {
  statement: unknown;
  signature: unknown;
  ip?: string | undefined;
  userAgent?: string | undefined;
}

export interface AttestResult {
  attestation: AttestationView;
  /** False when the attempt was already attested; the original stands. */
  created: boolean;
}

const LEARNER_SELECT = { learner: { select: { externalId: true } } } as const;

export function serializeAttestation(row: AttestationWithLearner): AttestationView {
  return {
    id: row.id,
    status: row.revokedAt ? 'revoked' : 'valid',
    attemptId: row.attemptId,
    courseId: row.courseId,
    courseVersionId: row.courseVersionId ?? null,
    learnerId: row.learner?.externalId ?? null,
    statement: row.statement,
    signature: row.signature,
    ip: row.ip ?? null,
    userAgent: row.userAgent ?? null,
    attestedAt: row.attestedAt.toISOString(),
    revokedAt: row.revokedAt?.toISOString() ?? null,
    revokedReason: row.revokedReason ?? null,
  };
}

/** Records, reads and revokes attestations. Everything is tenant-scoped by the caller. */
export class AttestationService {
  constructor(
    private readonly prisma: PrismaClient,
    private readonly events?: EventSink | undefined,
  ) {}

  /** Sign for an attempt. Attesting an attempt again returns the first attestation unchanged. */
  async attest(tenantId: string, attemptId: string, input: AttestInput): Promise<AttestResult> {
    const statement = typeof input.statement === 'string' ? input.statement.trim() : '';
    const signature = typeof input.signature === 'string' ? input.signature.trim() : '';
    if (!statement || statement.length > MAX_STATEMENT_LENGTH) {
      throw new AttestationError(
        400,
        'invalid_request',
        `statement must be a non-empty string of at most ${MAX_STATEMENT_LENGTH} characters`,
      );
    }
    if (!signature || signature.length > MAX_SIGNATURE_LENGTH) {
      throw new AttestationError(
        400,
        'invalid_request',
        `signature must be a non-empty string of at most ${MAX_SIGNATURE_LENGTH} characters`,
      );
    }

    const attempt = await this.prisma.attempt.findFirst({
      where: { id: attemptId, tenantId },
      select: {
        id: true,
        courseId: true,
        courseVersionId: true,
        learnerId: true,
        completionStatus: true,
        successStatus: true,
      },
    });
    if (!attempt) throw new AttestationError(404, 'attempt_not_found', 'Attempt not found');

    const existing = await this.prisma.attestation.findUnique({ where: { attemptId }, include: LEARNER_SELECT });
    if (existing) return { attestation: serializeAttestation(existing), created: false };

    if (!isCertificateEligible(attempt)) {
      throw new AttestationError(
        409,
        'attempt_not_eligible',
        'An attestation needs a completed attempt that has not failed',
      );
    }

    let row: AttestationWithLearner;
    try {
      row = await this.prisma.attestation.create({
        data: {
          tenantId,
          attemptId,
          courseId: attempt.courseId,
          courseVersionId: attempt.courseVersionId ?? null,
          learnerId: attempt.learnerId,
          statement,
          signature,
          ip: input.ip || null,
          userAgent: input.userAgent?.slice(0, MAX_USER_AGENT_LENGTH) || null,
        },
        include: LEARNER_SELECT,
      });
    } catch (err) {
      // Two submissions for the same attempt raced; the first one wins.
      if (!isUniqueViolation(err)) throw err;
      const raced = await this.prisma.attestation.findUnique({ where: { attemptId }, include: LEARNER_SELECT });
      if (!raced) throw err;
      return { attestation: serializeAttestation(raced), created: false };
    }
    const view = serializeAttestation(row);
    this.events?.emit(tenantId, 'attestation.recorded', eventData(view));
    return { attestation: view, created: true };
  }

  async get(tenantId: string, id: string): Promise<AttestationView> {
    return serializeAttestation(await this.find(tenantId, { id }));
  }

  async getForAttempt(tenantId: string, attemptId: string): Promise<AttestationView> {
    return serializeAttestation(await this.find(tenantId, { attemptId }));
  }

  async list(input: {
    tenantId: string;
    learnerId?: string | undefined;
    courseId?: string | undefined;
    status?: string | undefined;
    limit?: number | undefined;
    before?: string | undefined;
  }): Promise<{ data: AttestationView[]; pagination: { nextCursor: string | null; hasMore: boolean } }> {
    if (input.status !== undefined && input.status !== 'valid' && input.status !== 'revoked') {
      throw new AttestationError(400, 'invalid_request', 'status must be "valid" or "revoked"');
    }
    let before: Date | undefined;
    if (input.before) {
      before = new Date(input.before);
      if (Number.isNaN(before.getTime())) {
        throw new AttestationError(400, 'invalid_request', 'before must be an ISO timestamp');
      }
    }
    let learnerRowId: string | undefined;
    if (input.learnerId) {
      const learner = await this.prisma.learner.findUnique({
        where: { tenantId_externalId: { tenantId: input.tenantId, externalId: input.learnerId } },
        select: { id: true },
      });
      if (!learner) return { data: [], pagination: { nextCursor: null, hasMore: false } };
      learnerRowId = learner.id;
    }
    const limit = Math.min(Math.max(input.limit ?? 25, 1), 100);
    const rows = await this.prisma.attestation.findMany({
      where: {
        tenantId: input.tenantId,
        ...(learnerRowId ? { learnerId: learnerRowId } : {}),
        ...(input.courseId ? { courseId: input.courseId } : {}),
        ...(input.status === 'valid' ? { revokedAt: null } : {}),
        ...(input.status === 'revoked' ? { revokedAt: { not: null } } : {}),
        ...(before ? { attestedAt: { lt: before } } : {}),
      },
      orderBy: { attestedAt: 'desc' },
      take: limit + 1,
      include: LEARNER_SELECT,
    });
    const page = rows.slice(0, limit);
    const hasMore = rows.length > limit;
    return {
      data: page.map(serializeAttestation),
      pagination: { nextCursor: hasMore ? page.at(-1)!.attestedAt.toISOString() : null, hasMore },
    };
  }

  /** Revoke an attestation. Revoking twice keeps the first revocation. */
  async revoke(tenantId: string, id: string, reason?: string | undefined): Promise<AttestationView> {
    const existing = await this.find(tenantId, { id });
    if (existing.revokedAt) return serializeAttestation(existing);
    const updated = await this.prisma.attestation.update({
      where: { id: existing.id },
      data: { revokedAt: new Date(), revokedReason: reason?.trim() || null },
      include: LEARNER_SELECT,
    });
    const view = serializeAttestation(updated);
    this.events?.emit(tenantId, 'attestation.revoked', eventData(view));
    return view;
  }

  private async find(tenantId: string, where: { id: string } | { attemptId: string }): Promise<AttestationWithLearner> {
    const row = await this.prisma.attestation.findFirst({ where: { tenantId, ...where }, include: LEARNER_SELECT });
    if (!row) throw new AttestationError(404, 'attestation_not_found', 'Attestation not found');
    return row;
  }
}

function eventData(view: AttestationView): Record<string, unknown> {
  return {
    attestationId: view.id,
    attemptId: view.attemptId,
    courseId: view.courseId,
    courseVersionId: view.courseVersionId,
    learnerId: view.learnerId,
    signature: view.signature,
    attestedAt: view.attestedAt,
    revokedAt: view.revokedAt,
    revokedReason: view.revokedReason,
  };
}

function isUniqueViolation(err: unknown): boolean {
  return typeof err === 'object' && err !== null && (err as { code?: unknown }).code === 'P2002';
}
