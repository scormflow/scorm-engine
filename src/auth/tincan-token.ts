import type { FastifyInstance } from 'fastify';

/**
 * Tokens for the Tin Can launch flow.
 *
 * - The **auth token** rides in the launch URL's `auth` parameter as
 *   `Basic base64(tincan:<jwt>)`; the content sends it back on every LRS call.
 *   The JWT names the learner and registration, which scope what the LRS lets
 *   the content read and write, and the launch row, which revokes it.
 * - The **content token** rides in the path of engine-hosted package URLs
 *   (`/tincan/content/<token>/story.html`), as for cmi5. It names the same
 *   launch row, so revoking the launch also stops the package being served.
 */

export const TINCAN_AUTH_KIND = 'tincan';
export const TINCAN_CONTENT_KIND = 'tincan-content';

export interface TincanAuthPayload {
  kind: typeof TINCAN_AUTH_KIND;
  tenantId: string;
  launchId: string;
  courseId: string;
  registration: string;
  actorIfi: string;
}

export interface TincanContentPayload {
  kind: typeof TINCAN_CONTENT_KIND;
  tenantId: string;
  launchId: string;
  courseId: string;
}

const BASIC_USER = 'tincan';

/** The full `Authorization` header value the content is told to send. */
export function signTincanAuthorization(
  app: FastifyInstance,
  claims: Omit<TincanAuthPayload, 'kind'>,
  ttlSeconds: number,
): string {
  const jwt = app.jwt.sign({ kind: TINCAN_AUTH_KIND, ...claims }, { expiresIn: ttlSeconds });
  return `Basic ${Buffer.from(`${BASIC_USER}:${jwt}`, 'utf8').toString('base64')}`;
}

/** Decode `Authorization: Basic …` into a Tin Can launch claim, or null if it is not one. */
export function verifyTincanAuthorization(
  app: FastifyInstance,
  header: string | undefined,
): TincanAuthPayload | null {
  if (!header || !header.startsWith('Basic ')) return null;
  const decoded = Buffer.from(header.slice(6).trim(), 'base64').toString('utf8');
  const sep = decoded.indexOf(':');
  if (sep === -1 || decoded.slice(0, sep) !== BASIC_USER) return null;
  try {
    const payload = app.jwt.verify<TincanAuthPayload>(decoded.slice(sep + 1));
    return payload.kind === TINCAN_AUTH_KIND && typeof payload.launchId === 'string' ? payload : null;
  } catch {
    return null;
  }
}

export function signTincanContentToken(
  app: FastifyInstance,
  claims: Omit<TincanContentPayload, 'kind'>,
  ttlSeconds: number,
): string {
  return app.jwt.sign({ kind: TINCAN_CONTENT_KIND, ...claims }, { expiresIn: ttlSeconds });
}

export function verifyTincanContentToken(
  app: FastifyInstance,
  token: string,
): TincanContentPayload | null {
  try {
    const payload = app.jwt.verify<TincanContentPayload>(token);
    return payload.kind === TINCAN_CONTENT_KIND && typeof payload.launchId === 'string' ? payload : null;
  } catch {
    return null;
  }
}
