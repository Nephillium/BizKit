import { randomBytes } from 'node:crypto';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import { query, queryOne, pool } from './db';
import { publicSignupBlockReason, roleAfterAuthentication, superUserEmail } from './superUserPolicy';
import { demoSeedConfig, demoSeedRefusal } from './demoSeedPolicy';
import { MIN_PASSWORD_LENGTH } from './passwordPolicy';
import { recordSignIn } from './signInTracking';

export { isUserSuperUser, publicSignupBlockReason, roleAfterAuthentication } from './superUserPolicy';

export type UserRole = 'user' | 'admin';

export interface User {
  id: string;
  email: string;
  password_hash: string;
  role: UserRole;
  credits: number;
  usage_count: number;
  created_at: Date;
}

export interface JWTPayload {
  id: string;
  email: string;
  role: UserRole;
}

const INSECURE_JWT_SECRETS = new Set([
  'pitchcrafter-dev-secret',
  'bizkit-dev-secret',
  'replace-with-at-least-32-random-characters',
]);

export function getJwtSecret(): string {
  const secret = process.env.JWT_SECRET || process.env.SESSION_SECRET;
  if (!secret) {
    if (process.env.NODE_ENV === 'production') {
      throw new Error('JWT_SECRET or SESSION_SECRET is required in production');
    }
    return 'pitchcrafter-dev-secret';
  }
  if (
    process.env.NODE_ENV === 'production' &&
    (secret.length < 32 || INSECURE_JWT_SECRETS.has(secret))
  ) {
    throw new Error('JWT secret must be at least 32 characters and not a placeholder in production');
  }
  return secret;
}

/** New accounts start at 0 in production. Local demo signups can receive a small starter balance. */
export function signupCredits(): number {
  if (process.env.NODE_ENV === 'production') return 0;
  const raw = process.env.DEMO_SIGNUP_CREDITS;
  if (raw === undefined || raw.trim() === '') return 5;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 0 || parsed > 100) return 0;
  return parsed;
}
const SALT_ROUNDS = 10;

async function hashPassword(password: string): Promise<string> {
  return bcrypt.hash(password, SALT_ROUNDS);
}

/** Password login cannot succeed with this hash. Google-only accounts have no chosen password. */
export async function unusablePasswordHash(): Promise<string> {
  return hashPassword(randomBytes(32).toString('base64url'));
}

async function verifyPassword(password: string, hash: string): Promise<boolean> {
  return bcrypt.compare(password, hash);
}

export async function findUserByEmail(email: string): Promise<User | null> {
  return queryOne<User>(
    'SELECT id, email, password_hash, role, credits, usage_count, created_at FROM users WHERE email = $1',
    [email.toLowerCase().trim()]
  );
}

export async function findUserById(id: string): Promise<User | null> {
  return queryOne<User>(
    'SELECT id, email, password_hash, role, credits, usage_count, created_at FROM users WHERE id = $1',
    [id]
  );
}

export async function registerUser(
  email: string, 
  password: string
): Promise<User | { error: string }> {
  const normalizedEmail = email.toLowerCase().trim();

  const reserved = publicSignupBlockReason(normalizedEmail);
  if (reserved) {
    return { error: reserved };
  }
  
  const existing = await findUserByEmail(normalizedEmail);
  if (existing) {
    return { error: 'User already exists' };
  }
  
  const passwordHash = await hashPassword(password);
  const role: UserRole = 'user';
  const credits = signupCredits();
  
  const result = await queryOne<User>(
    `INSERT INTO users (email, password_hash, role, credits, usage_count) 
     VALUES ($1, $2, $3, $4, $5) 
     RETURNING id, email, password_hash, role, credits, usage_count, created_at`,
    [normalizedEmail, passwordHash, role, credits, 0]
  );
  
  if (!result) {
    return { error: 'Failed to create user' };
  }

  await recordSignIn(result.id);
  return result;
}

export async function loginUser(
  email: string, 
  password: string
): Promise<{ token: string; user: Omit<User, 'password_hash'> } | { error: string }> {
  const normalizedEmail = email.toLowerCase().trim();
  
  const user = await findUserByEmail(normalizedEmail);
  if (!user) {
    return { error: 'Invalid email or password' };
  }
  
  const valid = await verifyPassword(password, user.password_hash);
  if (!valid) {
    return { error: 'Invalid email or password' };
  }

  const role = roleAfterAuthentication(user.role, normalizedEmail);
  await recordSignIn(user.id);

  const token = generateToken({ ...user, role });
  const { password_hash, ...userWithoutPassword } = { ...user, role };
  return { token, user: userWithoutPassword };
}

export function generateToken(user: { id: string; email: string; role: UserRole }): string {
  const payload: JWTPayload = {
    id: user.id,
    email: user.email,
    role: user.role,
  };
  return jwt.sign(payload, getJwtSecret(), { expiresIn: '7d' });
}

export function verifyToken(token: string): JWTPayload | null {
  try {
    return jwt.verify(token, getJwtSecret()) as JWTPayload;
  } catch {
    return null;
  }
}

export function getTokenFromCookie(cookieHeader: string | undefined): string | null {
  if (!cookieHeader) return null;
  
  const cookies = cookieHeader.split(';').reduce((acc, cookie) => {
    const [key, value] = cookie.trim().split('=');
    acc[key] = value;
    return acc;
  }, {} as Record<string, string>);
  
  return cookies.bizkit_token || null;
}

export function getUserFromRequest(cookieHeader: string | undefined, authHeader?: string | undefined): JWTPayload | null {
  // First try Authorization header (for mobile apps)
  if (authHeader && authHeader.startsWith('Bearer ')) {
    const token = authHeader.substring(7);
    const payload = verifyToken(token);
    if (payload) return payload;
  }
  
  // Fall back to cookie (for web app)
  const token = getTokenFromCookie(cookieHeader);
  if (!token) return null;
  return verifyToken(token);
}

export async function getUserCredits(userId: string): Promise<number> {
  const user = await findUserById(userId);
  return user?.credits ?? 0;
}

export async function addCredits(
  userId: string, 
  amount: number, 
  reason: string
): Promise<boolean> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    
    const result = await client.query(
      'UPDATE users SET credits = credits + $1 WHERE id = $2 RETURNING credits',
      [amount, userId]
    );
    
    if (result.rowCount === 0) {
      await client.query('ROLLBACK');
      return false;
    }
    
    await client.query(
      'INSERT INTO credit_transactions (user_id, amount, reason) VALUES ($1, $2, $3)',
      [userId, amount, reason]
    );
    
    await client.query('COMMIT');
    return true;
  } catch (error) {
    await client.query('ROLLBACK');
    console.error('Failed to add credits:', error);
    return false;
  } finally {
    client.release();
  }
}

export type SuperUserProvisionStatus =
  | 'skipped'
  | 'created'
  | 'already_admin'
  | 'not_elevated'
  | 'invalid_password';

/**
 * Create the allowlisted admin from server environment variables.
 * Does not read the request body, and does not promote an existing non-admin
 * (that account may have been registered by someone else).
 */
export async function provisionSuperUser(): Promise<{ status: SuperUserProvisionStatus }> {
  const email = superUserEmail();
  const password = process.env.SUPER_USER_PASSWORD || '';
  if (!email || !password) {
    return { status: 'skipped' };
  }
  if (password.length < MIN_PASSWORD_LENGTH) {
    return { status: 'invalid_password' };
  }

  const existing = await findUserByEmail(email);
  if (existing) {
    return { status: existing.role === 'admin' ? 'already_admin' : 'not_elevated' };
  }

  const passwordHash = await hashPassword(password);
  try {
    const created = await queryOne<User>(
      `INSERT INTO users (email, password_hash, role, credits, usage_count, email_verified)
       VALUES ($1, $2, 'admin', 0, 0, TRUE)
       RETURNING id, email, password_hash, role, credits, usage_count, created_at`,
      [email, passwordHash]
    );
    return { status: created ? 'created' : 'not_elevated' };
  } catch (error) {
    const code = (error as { code?: string }).code;
    if (code !== '23505') throw error;
    const raced = await findUserByEmail(email);
    return { status: raced?.role === 'admin' ? 'already_admin' : 'not_elevated' };
  }
}

/**
 * Create or top up the local demo user. Always role "user".
 * Refuses when NODE_ENV=production, and never promotes or edits an admin.
 */
export async function seedDemoUser(): Promise<{ email: string; credits: number; created: boolean }> {
  const refusal = demoSeedRefusal();
  if (refusal) {
    throw new Error(refusal);
  }
  const { email, password, credits } = demoSeedConfig();
  const passwordHash = await hashPassword(password);
  const existing = await findUserByEmail(email);
  if (existing) {
    if (existing.role === 'admin') {
      throw new Error('Refusing to change an admin account from the demo seed');
    }
    const topUp = Math.max(0, credits - existing.credits);
    await query(
      'UPDATE users SET password_hash = $1, credits = GREATEST(credits, $2) WHERE id = $3 AND role <> \'admin\'',
      [passwordHash, credits, existing.id]
    );
    if (topUp > 0) {
      await query(
        'INSERT INTO credit_transactions (user_id, amount, reason) VALUES ($1, $2, $3)',
        [existing.id, topUp, 'demo seed']
      );
    }
    return { email, credits: Math.max(existing.credits, credits), created: false };
  }

  const created = await queryOne<User>(
    `INSERT INTO users (email, password_hash, role, credits, usage_count, email_verified)
     VALUES ($1, $2, 'user', $3, 0, TRUE)
     RETURNING id, email, password_hash, role, credits, usage_count, created_at`,
    [email, passwordHash, credits]
  );
  if (!created) {
    throw new Error('Failed to create demo user');
  }
  await query(
    'INSERT INTO credit_transactions (user_id, amount, reason) VALUES ($1, $2, $3)',
    [created.id, credits, 'demo seed']
  );
  return { email, credits, created: true };
}

export async function incrementUserUsage(userId: string): Promise<number> {
  const result = await queryOne<{ usage_count: number }>(
    'UPDATE users SET usage_count = usage_count + 1 WHERE id = $1 RETURNING usage_count',
    [userId]
  );
  return result?.usage_count ?? 0;
}
