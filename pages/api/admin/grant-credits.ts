import type { NextApiRequest, NextApiResponse } from 'next';
import { adminSecretHeader, adminSecretStatus } from '../../../lib/adminAuth';
import { grantCreditsForEmails, parseGrantRequest } from '../../../lib/creditGrants';

/**
 * Add tester credits. Requires header `x-admin-secret` equal to `ADMIN_SECRET`.
 * The secret is compared in constant time and is never logged.
 */
export default async function handler(req: NextApiRequest, res: NextApiResponse) {
  const decision = adminSecretStatus(adminSecretHeader(req.headers), process.env.ADMIN_SECRET);
  if (decision === 'unauthorized') {
    return res.status(401).json({ ok: false, error: 'unauthorized' });
  }
  if (decision !== 'ok') {
    return res.status(403).json({ ok: false, error: 'forbidden' });
  }

  if (req.method !== 'POST') {
    return res.status(405).json({ ok: false, error: 'method_not_allowed' });
  }

  const body = req.body;
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return res.status(400).json({
      ok: false,
      error: 'invalid_request',
      message: 'JSON object required',
    });
  }

  const record = body as { emails?: unknown; amount?: unknown; grantKey?: unknown };
  const parsed = parseGrantRequest({
    emails: record.emails,
    amount: record.amount,
    grantKey: record.grantKey,
  });
  if (!parsed.ok) {
    return res.status(400).json({ ok: false, error: parsed.error, message: parsed.message });
  }

  try {
    const results = await grantCreditsForEmails({
      emails: parsed.emails,
      amount: parsed.amount,
      grantKey: parsed.grantKey,
      apply: true,
    });
    return res.status(200).json({
      ok: true,
      grantKey: parsed.grantKey,
      amount: parsed.amount,
      results,
    });
  } catch (error) {
    const code = error && typeof error === 'object' && 'code' in error
      ? String((error as { code?: unknown }).code ?? '')
      : '';
    console.error(`Credit grant failed${code ? ` (${code})` : ''}`);
    if (code === '42P01') {
      return res.status(500).json({
        ok: false,
        error: 'schema_missing',
        message: 'Run init-db so credit_grants exists.',
      });
    }
    return res.status(500).json({ ok: false, error: 'grant_failed' });
  }
}
