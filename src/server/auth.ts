/**
 * @file auth.ts
 * Server-only authentication and session management for ODAK Rattrapage Manager (ORM).
 * Uses Node.js crypto (scrypt) for secure password hashing and constant-time verification.
 * Supports PostgreSQL (DATABASE_URL) on Vercel as well as secure local storage fallback.
 */

import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import pg from 'pg';

// Defensive check: prevent client-side execution
if (typeof window !== 'undefined') {
  throw new Error('FATAL: src/server/auth.ts is server-only and must never be loaded in browser bundles.');
}

const CREDENTIALS_FILE = path.resolve(process.cwd(), '.admin-store.json');

export interface AuthenticatedUser {
  name: string;
  email: string;
  role: string;
}

export interface UserSession {
  token: string;
  user: AuthenticatedUser;
  createdAt: number;
  expiresAt: number;
}

interface StoredCredentials {
  email: string;
  name: string;
  salt: string;
  hash: string;
  provisionedAt: string;
}

// In-memory active session store (token -> UserSession)
const activeSessions = new Map<string, UserSession>();

// Rate limiting store: identifier -> { attempts: number, lockedUntil: number }
const loginAttemptTracker = new Map<string, { attempts: number; lockedUntil: number }>();
const MAX_LOGIN_ATTEMPTS = 5;
const LOCKOUT_DURATION_MS = 15 * 60 * 1000; // 15 minutes

// Session TTL: 24 hours
const SESSION_TTL_MS = 24 * 60 * 60 * 1000;

export const DEFAULT_ADMIN_EMAIL = process.env.ADMIN_EMAIL?.trim().toLowerCase() || 'odak.pedago.assistance@gmail.com';
export const DEFAULT_ADMIN_NAME = process.env.ADMIN_NAME?.trim() || 'ODAK Pedago';
export const DEFAULT_ADMIN_ROLE = 'Administrateur';
const DEFAULT_INITIAL_PASSWORD = 'A0dm@ikn';

// PostgreSQL Pool if DATABASE_URL is provided
let pgPool: pg.Pool | null = null;
const rawDbUrlAuth = process.env.DATABASE_URL?.trim().replace(/^["'](.+)["']$/, '$1');
if (rawDbUrlAuth) {
  try {
    pgPool = new pg.Pool({
      connectionString: rawDbUrlAuth,
      ssl: rawDbUrlAuth.includes('localhost') ? false : { rejectUnauthorized: false },
    });
    // Initialize table asynchronously
    pgPool.query(`
      CREATE TABLE IF NOT EXISTS admin_credentials (
        id SERIAL PRIMARY KEY,
        email TEXT UNIQUE NOT NULL,
        name TEXT NOT NULL,
        salt TEXT NOT NULL,
        hash TEXT NOT NULL,
        provisioned_at TEXT NOT NULL
      );
    `).catch(err => {
      console.error('Failed to initialize admin_credentials table in PostgreSQL:', err);
    });
  } catch (err) {
    console.error('Failed to initialize PostgreSQL pool in auth.ts:', err);
  }
}

/**
 * Check rate limit for login attempts
 */
export function checkRateLimit(identifier: string): { allowed: boolean; retryAfterSeconds?: number } {
  const now = Date.now();
  const record = loginAttemptTracker.get(identifier);
  if (!record) return { allowed: true };

  if (record.lockedUntil > now) {
    const retryAfterSeconds = Math.ceil((record.lockedUntil - now) / 1000);
    return { allowed: false, retryAfterSeconds };
  }

  if (record.lockedUntil <= now && record.attempts >= MAX_LOGIN_ATTEMPTS) {
    loginAttemptTracker.delete(identifier);
    return { allowed: true };
  }

  return { allowed: true };
}

export function recordFailedAttempt(identifier: string) {
  const now = Date.now();
  const record = loginAttemptTracker.get(identifier) || { attempts: 0, lockedUntil: 0 };
  record.attempts += 1;
  if (record.attempts >= MAX_LOGIN_ATTEMPTS) {
    record.lockedUntil = now + LOCKOUT_DURATION_MS;
  }
  loginAttemptTracker.set(identifier, record);
}

export function resetRateLimit(identifier: string) {
  loginAttemptTracker.delete(identifier);
}

/**
 * Hash password using scrypt with random salt
 */
export function hashPassword(password: string, salt: string): string {
  return crypto.scryptSync(password, salt, 64).toString('hex');
}

/**
 * Generate cryptographically secure random salt
 */
export function generateSalt(): string {
  return crypto.randomBytes(16).toString('hex');
}

/**
 * Ensure default admin credentials exist (A0dm@ikn)
 */
export async function ensureDefaultAdminInitialized(): Promise<void> {
  const creds = await getStoredAdminCredentialsAsync();
  if (!creds) {
    const salt = generateSalt();
    const hash = hashPassword(DEFAULT_INITIAL_PASSWORD, salt);
    const provisionedAt = new Date().toISOString();

    if (pgPool) {
      try {
        await pgPool.query(
          `INSERT INTO admin_credentials (email, name, salt, hash, provisioned_at) VALUES ($1, $2, $3, $4, $5)
           ON CONFLICT (email) DO UPDATE SET salt = $3, hash = $4, provisioned_at = $5`,
          [DEFAULT_ADMIN_EMAIL, DEFAULT_ADMIN_NAME, salt, hash, provisionedAt]
        );
        return;
      } catch (err) {
        console.error('Failed to insert default admin into PostgreSQL:', err);
      }
    }

    // Fallback to local file if DB not available
    const localCreds: StoredCredentials = {
      email: DEFAULT_ADMIN_EMAIL,
      name: DEFAULT_ADMIN_NAME,
      salt,
      hash,
      provisionedAt,
    };
    try {
      fs.writeFileSync(CREDENTIALS_FILE, JSON.stringify(localCreds, null, 2), { mode: 0o600 });
    } catch (err) {
      console.error('Failed to write local admin credentials file:', err);
    }
  }
}

/**
 * Check whether credentials exist in database or disk storage
 */
export async function getStoredAdminCredentialsAsync(): Promise<StoredCredentials | null> {
  const envHash = process.env.ADMIN_PASSWORD_HASH?.trim();
  const envSalt = process.env.ADMIN_PASSWORD_SALT?.trim();

  if (envHash && envSalt) {
    return {
      email: DEFAULT_ADMIN_EMAIL,
      name: DEFAULT_ADMIN_NAME,
      salt: envSalt,
      hash: envHash,
      provisionedAt: 'ENVIRONMENT',
    };
  }

  if (pgPool) {
    try {
      const res = await pgPool.query('SELECT email, name, salt, hash, provisioned_at FROM admin_credentials LIMIT 1');
      if (res.rows.length > 0) {
        const row = res.rows[0];
        return {
          email: row.email,
          name: row.name,
          salt: row.salt,
          hash: row.hash,
          provisionedAt: row.provisioned_at,
        };
      }
    } catch (err) {
      console.error('Failed to query admin_credentials from PostgreSQL:', err);
    }
  }

  try {
    if (fs.existsSync(CREDENTIALS_FILE)) {
      const raw = fs.readFileSync(CREDENTIALS_FILE, 'utf-8');
      const data = JSON.parse(raw);
      if (data && data.hash && data.salt) {
        return data as StoredCredentials;
      }
    }
  } catch {
    // Disk read failed
  }

  return null;
}

export function getStoredAdminCredentials(): StoredCredentials | null {
  const envHash = process.env.ADMIN_PASSWORD_HASH?.trim();
  const envSalt = process.env.ADMIN_PASSWORD_SALT?.trim();

  if (envHash && envSalt) {
    return {
      email: DEFAULT_ADMIN_EMAIL,
      name: DEFAULT_ADMIN_NAME,
      salt: envSalt,
      hash: envHash,
      provisionedAt: 'ENVIRONMENT',
    };
  }

  try {
    if (fs.existsSync(CREDENTIALS_FILE)) {
      const raw = fs.readFileSync(CREDENTIALS_FILE, 'utf-8');
      const data = JSON.parse(raw);
      if (data && data.hash && data.salt) {
        return data as StoredCredentials;
      }
    }
  } catch {
    // Disk read failed
  }

  return null;
}

export function isAdministratorConfigured(): boolean {
  return getStoredAdminCredentials() !== null;
}

export function provisionAdministrator(password: string): { success: boolean; message: string } {
  if (!password || password.length < 8) {
    throw new Error('Le mot de passe doit comporter au moins 8 caractères.');
  }

  const salt = generateSalt();
  const hash = hashPassword(password, salt);
  const provisionedAt = new Date().toISOString();

  const creds: StoredCredentials = {
    email: DEFAULT_ADMIN_EMAIL,
    name: DEFAULT_ADMIN_NAME,
    salt,
    hash,
    provisionedAt,
  };

  try {
    fs.writeFileSync(CREDENTIALS_FILE, JSON.stringify(creds, null, 2), { mode: 0o600 });
  } catch (err) {
    throw new Error('Échec de l’écriture des identifiants sécurisés sur le serveur.');
  }

  if (pgPool) {
    pgPool.query(
      `INSERT INTO admin_credentials (email, name, salt, hash, provisioned_at) VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (email) DO UPDATE SET salt = $3, hash = $4, provisioned_at = $5`,
      [creds.email, creds.name, creds.salt, creds.hash, creds.provisionedAt]
    ).catch(err => {
      console.error('Failed to save credentials in PostgreSQL:', err);
    });
  }

  return {
    success: true,
    message: `Compte administrateur initialisé avec succès pour ${DEFAULT_ADMIN_NAME} (${DEFAULT_ADMIN_EMAIL}).`,
  };
}

/**
 * Constant-time password validation supporting username ('admin') or email.
 * Strictly uses secure hashed password verification (A0dm@ikn default).
 */
export async function verifyCredentialsAsync(loginInput: string, passwordInput: string): Promise<AuthenticatedUser | null> {
  const normalizedLogin = (loginInput || '').trim().toLowerCase();
  const isUsernameMatch = normalizedLogin === 'admin';
  const isEmailMatch = normalizedLogin === DEFAULT_ADMIN_EMAIL.toLowerCase();

  if (!isUsernameMatch && !isEmailMatch) {
    return null;
  }

  // Ensure default admin (A0dm@ikn) is initialized if not present
  await ensureDefaultAdminInitialized();

  const creds = await getStoredAdminCredentialsAsync();
  if (!creds) {
    return null;
  }

  const testHash = hashPassword(passwordInput, creds.salt);
  const testBuffer = Buffer.from(testHash, 'hex');
  const storedBuffer = Buffer.from(creds.hash, 'hex');

  if (testBuffer.length !== storedBuffer.length) {
    return null;
  }

  const match = crypto.timingSafeEqual(testBuffer, storedBuffer);
  if (!match) {
    return null;
  }

  return {
    name: creds.name || DEFAULT_ADMIN_NAME,
    email: creds.email || DEFAULT_ADMIN_EMAIL,
    role: DEFAULT_ADMIN_ROLE,
  };
}

export function verifyCredentials(loginInput: string, passwordInput: string): AuthenticatedUser | null {
  const creds = getStoredAdminCredentials();
  if (!creds) {
    const normalizedLogin = (loginInput || '').trim().toLowerCase();
    if ((normalizedLogin === 'admin' || normalizedLogin === DEFAULT_ADMIN_EMAIL.toLowerCase()) && passwordInput === DEFAULT_INITIAL_PASSWORD) {
      return {
        name: DEFAULT_ADMIN_NAME,
        email: DEFAULT_ADMIN_EMAIL,
        role: DEFAULT_ADMIN_ROLE,
      };
    }
    return null;
  }

  const normalizedLogin = (loginInput || '').trim().toLowerCase();
  const isUsernameMatch = normalizedLogin === 'admin';
  const isEmailMatch = normalizedLogin === DEFAULT_ADMIN_EMAIL.toLowerCase();

  if (!isUsernameMatch && !isEmailMatch) {
    return null;
  }

  const testHash = hashPassword(passwordInput, creds.salt);
  const testBuffer = Buffer.from(testHash, 'hex');
  const storedBuffer = Buffer.from(creds.hash, 'hex');

  if (testBuffer.length !== storedBuffer.length) {
    return null;
  }

  const match = crypto.timingSafeEqual(testBuffer, storedBuffer);
  if (!match) {
    return null;
  }

  return {
    name: creds.name || DEFAULT_ADMIN_NAME,
    email: creds.email || DEFAULT_ADMIN_EMAIL,
    role: DEFAULT_ADMIN_ROLE,
  };
}

export function createSession(user: AuthenticatedUser): UserSession {
  const token = crypto.randomBytes(32).toString('hex');
  const now = Date.now();
  const session: UserSession = {
    token,
    user,
    createdAt: now,
    expiresAt: now + SESSION_TTL_MS,
  };

  activeSessions.set(token, session);
  return session;
}

export function validateSession(token: string | undefined): UserSession | null {
  if (!token) return null;

  const session = activeSessions.get(token);
  if (!session) return null;

  if (Date.now() > session.expiresAt) {
    activeSessions.delete(token);
    return null;
  }

  return session;
}

export function invalidateSession(token: string | undefined): boolean {
  if (!token) return false;
  return activeSessions.delete(token);
}
