import { pool, queryOne } from './db';

export const MAX_GRANT_EMAILS = 200;
export const DEFAULT_GRANT_AMOUNT = 100;
export const MIN_GRANT_AMOUNT = 1;
export const MAX_GRANT_AMOUNT = 1000;
export const MAX_GRANT_KEY_LENGTH = 128;

const GRANT_KEY_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export type CreditGrantStatus = 'granted' | 'already_granted' | 'user_not_found' | 'would_grant';

export type CreditGrantResult = {
  email: string;
  status: CreditGrantStatus;
  credits?: number;
};

export type ParsedGrantRequest =
  | { ok: true; emails: string[]; amount: number; grantKey: string }
  | { ok: false; error: 'invalid_request'; message: string };

type GrantRow = {
  id: string;
  credits: number;
  already: boolean;
};

function asInt(value: unknown): number {
  const parsed = typeof value === 'number' ? value : Number(value);
  if (!Number.isInteger(parsed)) {
    throw new Error('Invalid credit balance');
  }
  return parsed;
}

/**
 * Validate a grant payload. `amount` omitted means 100.
 * Emails are trimmed and lowercased. The message does not echo the address.
 */
export function parseGrantRequest(input: {
  emails: unknown;
  amount: unknown;
  grantKey: unknown;
}): ParsedGrantRequest {
  const amount = input.amount === undefined ? DEFAULT_GRANT_AMOUNT : input.amount;
  if (
    typeof amount !== 'number' ||
    !Number.isInteger(amount) ||
    amount < MIN_GRANT_AMOUNT ||
    amount > MAX_GRANT_AMOUNT
  ) {
    return {
      ok: false,
      error: 'invalid_request',
      message: `amount must be an integer from ${MIN_GRANT_AMOUNT} to ${MAX_GRANT_AMOUNT}`,
    };
  }

  const grantKey = typeof input.grantKey === 'string' ? input.grantKey.trim() : input.grantKey;
  if (typeof grantKey !== 'string' || grantKey.length > MAX_GRANT_KEY_LENGTH || !GRANT_KEY_PATTERN.test(grantKey)) {
    return {
      ok: false,
      error: 'invalid_request',
      message: 'grantKey must be 1 to 128 characters: letters, digits, and . _ : -',
    };
  }

  if (!Array.isArray(input.emails) || input.emails.length < 1 || input.emails.length > MAX_GRANT_EMAILS) {
    return {
      ok: false,
      error: 'invalid_request',
      message: `emails must be an array of 1 to ${MAX_GRANT_EMAILS} addresses`,
    };
  }

  const emails: string[] = [];
  for (const entry of input.emails) {
    if (typeof entry !== 'string') {
      return { ok: false, error: 'invalid_request', message: 'each email must be a string' };
    }
    const email = entry.trim().toLowerCase();
    if (email.length > 320 || !EMAIL_PATTERN.test(email)) {
      return { ok: false, error: 'invalid_request', message: 'each email must be a single address' };
    }
    emails.push(email);
  }

  return { ok: true, emails, amount, grantKey };
}

async function grantOne(email: string, amount: number, grantKey: string): Promise<CreditGrantResult> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const existing = await client.query<{ id: string; credits: number }>(
      `SELECT id, COALESCE(credits, 0)::int AS credits
       FROM users
       WHERE email = $1
       FOR UPDATE`,
      [email],
    );
    const user = existing.rows[0];
    if (!user) {
      await client.query('ROLLBACK');
      return { email, status: 'user_not_found' };
    }

    const inserted = await client.query<{ id: number }>(
      `INSERT INTO credit_grants (user_id, grant_key, amount)
       VALUES ($1, $2, $3)
       ON CONFLICT (user_id, grant_key) DO NOTHING
       RETURNING id`,
      [user.id, grantKey, amount],
    );
    if ((inserted.rowCount ?? 0) === 0) {
      await client.query('ROLLBACK');
      return { email, status: 'already_granted', credits: asInt(user.credits) };
    }

    const updated = await client.query<{ credits: number }>(
      `UPDATE users
       SET credits = COALESCE(credits, 0) + $1
       WHERE id = $2
       RETURNING COALESCE(credits, 0)::int AS credits`,
      [amount, user.id],
    );
    const credits = updated.rows[0]?.credits;
    if (credits === undefined) {
      await client.query('ROLLBACK');
      throw new Error('Credit balance was not updated');
    }

    await client.query(
      `INSERT INTO credit_transactions (user_id, amount, reason)
       VALUES ($1, $2, $3)`,
      [user.id, amount, `admin-grant:${grantKey}`],
    );
    await client.query('COMMIT');
    return { email, status: 'granted', credits: asInt(credits) };
  } catch (error) {
    try {
      await client.query('ROLLBACK');
    } catch {
      // The transaction may already be closed.
    }
    throw error;
  } finally {
    client.release();
  }
}

async function previewOne(
  email: string,
  grantKey: string,
  seen: Set<string>,
): Promise<CreditGrantResult> {
  const row = await queryOne<GrantRow>(
    `SELECT u.id,
            COALESCE(u.credits, 0)::int AS credits,
            EXISTS (
              SELECT 1 FROM credit_grants g
              WHERE g.user_id = u.id AND g.grant_key = $2
            ) AS already
     FROM users u
     WHERE u.email = $1`,
    [email, grantKey],
  );
  if (!row) return { email, status: 'user_not_found' };
  const credits = asInt(row.credits);
  if (row.already || seen.has(email)) {
    return { email, status: 'already_granted', credits };
  }
  seen.add(email);
  return { email, status: 'would_grant', credits };
}

/**
 * Grant credits to existing accounts.
 * `apply: false` only reads. `apply: true` inserts a `credit_grants` row and
 * increases `users.credits` in one transaction, and only when the insert
 * created a row. The same `(user_id, grant_key)` does not add credits again.
 */
export async function grantCreditsForEmails(input: {
  emails: string[];
  amount: number;
  grantKey: string;
  apply: boolean;
}): Promise<CreditGrantResult[]> {
  const results: CreditGrantResult[] = [];
  const seen = new Set<string>();
  for (const email of input.emails) {
    if (input.apply) {
      results.push(await grantOne(email, input.amount, input.grantKey));
    } else {
      results.push(await previewOne(email, input.grantKey, seen));
    }
  }
  return results;
}
