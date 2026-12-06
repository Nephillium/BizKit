#!/usr/bin/env node
/**
 * Grant PitchCrafter tester credits.
 *
 * Dry-run is the default. It reads users and credit_grants and leaves rows
 * unchanged. Pass --apply to insert a grant and increase users.credits.
 *
 *   node --import tsx scripts/grant-credits.mjs --grant-key tester-100-2026-12 reviewer@example.com
 *   node --import tsx scripts/grant-credits.mjs --apply --grant-key tester-100-2026-12 --file testers.txt
 *
 * DATABASE_URL comes from the environment (a local .env fills it in only when
 * it is unset). The URL is not printed.
 */

import { readFileSync, statSync } from 'node:fs';
import path from 'node:path';

const MAX_EMAIL_FILE_BYTES = 64 * 1024;

function fail(message) {
  console.error(message);
  process.exit(1);
}

function printHelp() {
  console.log(`Usage:
  node --import tsx scripts/grant-credits.mjs [--dry-run | --apply] [--amount 100] --grant-key KEY [--file path] [email ...]

Dry-run is the default and leaves balances unchanged. --apply writes.
--amount defaults to 100 (integer 1 to 1000). At most 200 emails.
--file is one address per line. Blank lines and lines starting with # are skipped.

Example:
  node --import tsx scripts/grant-credits.mjs --grant-key tester-100-2026-12 reviewer@example.com
  node --import tsx scripts/grant-credits.mjs --apply --amount 100 --grant-key tester-100-2026-12 --file testers.txt

DATABASE_URL is read from the environment and is not printed.`);
}

function optionValue(argv, index, name) {
  const arg = argv[index];
  const prefix = `${name}=`;
  if (arg.startsWith(prefix)) {
    const value = arg.slice(prefix.length);
    if (!value) fail(`${name} needs a value`);
    return { value, next: index };
  }
  const value = argv[index + 1];
  if (!value || value.startsWith('--')) fail(`${name} needs a value`);
  return { value, next: index + 1 };
}

function parseArgs(argv) {
  const options = {
    apply: false,
    dryRun: false,
    help: false,
    amount: undefined,
    grantKey: undefined,
    file: undefined,
    emails: [],
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      options.help = true;
    } else if (arg === '--apply') {
      options.apply = true;
    } else if (arg === '--dry-run') {
      options.dryRun = true;
    } else if (arg === '--amount' || arg.startsWith('--amount=')) {
      const taken = optionValue(argv, i, '--amount');
      options.amount = taken.value;
      i = taken.next;
    } else if (arg === '--grant-key' || arg.startsWith('--grant-key=')) {
      const taken = optionValue(argv, i, '--grant-key');
      options.grantKey = taken.value;
      i = taken.next;
    } else if (arg === '--file' || arg.startsWith('--file=')) {
      const taken = optionValue(argv, i, '--file');
      options.file = taken.value;
      i = taken.next;
    } else if (arg.startsWith('--')) {
      fail(`Unknown option ${arg}`);
    } else {
      options.emails.push(arg);
    }
  }
  return options;
}

function assertEmailFile(filePath) {
  const base = path.basename(filePath);
  if (base === '.env' || base.startsWith('.env.') || base.endsWith('.env')) {
    fail('Refusing to read an environment file as an email list.');
  }
}

function emailsFromFile(filePath) {
  assertEmailFile(filePath);
  let stat;
  try {
    stat = statSync(filePath);
  } catch {
    fail('Email file not found.');
  }
  if (!stat.isFile()) fail('Email list path is not a file.');
  if (stat.size > MAX_EMAIL_FILE_BYTES) fail('Email file is too large.');
  const text = readFileSync(filePath, 'utf8');
  const emails = [];
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    emails.push(trimmed);
  }
  return emails;
}

function safeError(error) {
  const message = error instanceof Error ? error.message : 'Grant failed';
  return message.replace(/postgres(?:ql)?:\/\/\S+/gi, 'postgres://redacted');
}

function printReport(mode, grantKey, amount, results) {
  const counts = {
    granted: 0,
    would_grant: 0,
    already_granted: 0,
    user_not_found: 0,
  };
  console.log(`mode: ${mode}`);
  console.log(`grant_key: ${grantKey}`);
  console.log(`amount: ${amount}`);
  for (const row of results) {
    counts[row.status] += 1;
    if (row.status === 'user_not_found') {
      console.log(`${row.email}\t${row.status}`);
    } else if (row.status === 'would_grant') {
      const next = row.credits + amount;
      console.log(`${row.email}\twould_grant\tcredits=${row.credits}\tnext=${next}`);
    } else {
      console.log(`${row.email}\t${row.status}\tcredits=${row.credits}`);
    }
  }
  console.log(
    `granted=${counts.granted} would_grant=${counts.would_grant} already_granted=${counts.already_granted} user_not_found=${counts.user_not_found}`,
  );
}

const options = parseArgs(process.argv.slice(2));
if (options.help) {
  printHelp();
  process.exit(0);
}
if (options.apply && options.dryRun) {
  fail('Pass either --apply or --dry-run.');
}

const fileEmails = options.file ? emailsFromFile(options.file) : [];
const emails = [...fileEmails, ...options.emails];

let amount = 100;
if (options.amount !== undefined) {
  if (!/^[0-9]+$/.test(options.amount)) fail('amount must be an integer from 1 to 1000');
  amount = Number(options.amount);
}

let loadLocalEnv;
let pool;
let parseGrantRequest;
let grantCreditsForEmails;
try {
  ({ loadLocalEnv } = await import('./load-env.ts'));
  loadLocalEnv();
  if (!process.env.DATABASE_URL) {
    fail('DATABASE_URL is not set.');
  }
  ({ pool } = await import('../lib/db.ts'));
  ({ parseGrantRequest, grantCreditsForEmails } = await import('../lib/creditGrants.ts'));
} catch (error) {
  const message = error instanceof Error ? error.message : '';
  if (
    message.includes('Unknown file extension') ||
    message.includes('ERR_UNKNOWN_FILE_EXTENSION') ||
    message.includes('.ts')
  ) {
    fail('Run this script with: node --import tsx scripts/grant-credits.mjs');
  }
  fail(safeError(error));
}

const parsed = parseGrantRequest({
  emails,
  amount,
  grantKey: options.grantKey,
});
if (!parsed.ok) {
  console.error(parsed.message);
  await pool.end();
  process.exit(1);
}

try {
  const results = await grantCreditsForEmails({
    emails: parsed.emails,
    amount: parsed.amount,
    grantKey: parsed.grantKey,
    apply: options.apply,
  });
  printReport(options.apply ? 'apply' : 'dry-run', parsed.grantKey, parsed.amount, results);
} catch (error) {
  const code = error && typeof error === 'object' && 'code' in error ? String(error.code ?? '') : '';
  if (code === '42P01') {
    console.error('Run npm run db:init or POST /api/init-db so credit_grants exists.');
  } else {
    console.error(safeError(error));
  }
  process.exitCode = 1;
} finally {
  await pool.end();
}
