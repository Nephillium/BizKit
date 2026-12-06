import { createHash, timingSafeEqual } from 'node:crypto';
import type { IncomingHttpHeaders } from 'node:http';

/** Header for `POST /api/admin/grant-credits`. Never log its value. */
export const ADMIN_SECRET_HEADER = 'x-admin-secret';

export type AdminSecretStatus = 'ok' | 'unauthorized' | 'forbidden';

/**
 * Compare `x-admin-secret` to `ADMIN_SECRET`.
 * Both sides are hashed to a fixed length before `timingSafeEqual`, so a
 * different length does not skip the compare and the secret is not logged.
 * An unset secret or a missing header is unauthorized. A present value that
 * does not match is forbidden.
 */
export function adminSecretStatus(
  header: string | string[] | undefined,
  secret: string | undefined,
): AdminSecretStatus {
  const expected = secret ?? '';
  if (expected.length === 0) return 'unauthorized';
  if (Array.isArray(header)) {
    if (header.length !== 1) return 'forbidden';
  }
  const supplied = Array.isArray(header) ? header[0] ?? '' : header ?? '';
  if (supplied.length === 0) return 'unauthorized';
  const expectedHash = createHash('sha256').update(expected).digest();
  const suppliedHash = createHash('sha256').update(supplied).digest();
  return timingSafeEqual(expectedHash, suppliedHash) ? 'ok' : 'forbidden';
}

export function adminSecretHeader(headers: IncomingHttpHeaders): string | string[] | undefined {
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === ADMIN_SECRET_HEADER) return value;
  }
  return undefined;
}
