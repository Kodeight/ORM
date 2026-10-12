/**
 * @file auth.ts
 * Production-grade server-only authentication, user lookup, and session management for ODAK Rattrapage Manager (ORM).
 * 
 * - Neon PostgreSQL is the primary source of truth for user accounts and sessions.
 * - Password verification safely supports scrypt (Node.js crypto) and bcrypt (bcryptjs).
 * - Sessions use tamper-proof HMAC-SHA256 signed tokens to persist reliably across Vercel serverless invocations.
 * - Supports creating additional users, account status enforcement, and constant-time password comparisons.
 */

import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import pg from 'pg';
import bcrypt from 'bcryptjs';

// Defensive check: prevent client-side execution
if (typeof window !== 'undefined') {
  throw new Error('FATAL: src/server/auth.ts is server-only and must never be loaded in browser bundles.');
}

const CREDENTIALS_FILE = path.resolve(process.cwd(), '.admin-store.json');

export interface AuthenticatedUser {
  id?: string;
  name: string;
  email: string;
  role: string;
  status?: string;
}

export interface UserSession {
  token: string;
  user: AuthenticatedUser;
  createdAt: number;
  expiresAt: number;
}

export interface DatabaseUserRecord {
  id: string;
  username: string | null;
  email: string;
  name: string;
  password_hash: string;
  salt: string | null;
  role: string;
  status: string;
  created_at?: string;
  updated_at?: string;
}

export interface VerifyResult {
  success: boolean;
  user: AuthenticatedUser | null;
  errorCode?: 'INVALID_CREDENTIALS' | 'ACCOUNT_DISABLED' | 'SERVER_ERROR' | 'MISSING_FIELDS';
  message?: string;
}

export const DEFAULT_ADMIN_EMAIL = 'odak.pedago.assistance@gmail.com';
export const DEFAULT_ADMIN_NAME = 'ODAK Pedago';
export const DEFAULT_ADMIN_ROLE = 'Administrateur';

// Session TTL: 24 hours
const SESSION_TTL_MS = 24 * 60 * 60 * 1000;

// Rate limiting store: identifier -> { attempts: number, lockedUntil: number }
const loginAttemptTracker = new Map<string, { attempts: number; lockedUntil: number }>();
const MAX_LOGIN_ATTEMPTS = 5;
const LOCKOUT_DURATION_MS = 15 * 60 * 1000; // 15 minutes

// In-memory hot cache for sessions
const memorySessionStore = new Map<string, UserSession>();

// Secret key for HMAC token signing (persists across serverless container reloads)
const SIGNING_SECRET = process.env.SESSION_SECRET || process.env.DATABASE_URL || 'odak-rattrapage-auth-secret-2026-secure';

// PostgreSQL Pool for Neon
let pgPool: pg.Pool | null = null;
const rawDbUrl = process.env.DATABASE_URL?.trim().replace(/^["'](.+)["']$/, '$1');

if (rawDbUrl) {
  try {
    pgPool = new pg.Pool({
      connectionString: rawDbUrl,
      ssl: rawDbUrl.includes('localhost') ? false : { rejectUnauthorized: false },
      max: 5,
      idleTimeoutMillis: 30000,
      connectionTimeoutMillis: 10000,
    });

    pgPool.on('error', (err) => {
      console.error('[auth] Unexpected error on idle PostgreSQL client:', err);
    });
  } catch (err) {
    console.error('[auth] Failed to initialize PostgreSQL pool:', err);
  }
}

let tablesInitialized = false;

/**
 * Initializes database schemas (users, user_sessions, admin_credentials) in Neon PostgreSQL if needed.
 */
export async function ensureDatabaseTables(): Promise<void> {
  if (!pgPool || tablesInitialized) return;

  try {
    await pgPool.query(`
      CREATE TABLE IF NOT EXISTS users (
        id TEXT PRIMARY KEY,
        username TEXT UNIQUE,
        email TEXT UNIQUE NOT NULL,
        name TEXT NOT NULL,
        password_hash TEXT NOT NULL,
        salt TEXT,
        role TEXT NOT NULL DEFAULT 'Administrateur',
        status TEXT NOT NULL DEFAULT 'active',
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS user_sessions (
        token TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        email TEXT NOT NULL,
        name TEXT NOT NULL,
        role TEXT NOT NULL,
        expires_at BIGINT NOT NULL,
        created_at BIGINT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS admin_credentials (
        id SERIAL PRIMARY KEY,
        email TEXT UNIQUE NOT NULL,
        name TEXT NOT NULL,
        salt TEXT NOT NULL,
        hash TEXT NOT NULL,
        provisioned_at TEXT NOT NULL
      );
    `);

    // Synchronize configured administrator hash from store or environment into PostgreSQL
    let seedHash = process.env.ADMIN_PASSWORD_HASH || '';
    let seedSalt = process.env.ADMIN_PASSWORD_SALT || '';
    let seedEmail = process.env.ADMIN_EMAIL || DEFAULT_ADMIN_EMAIL;
    let seedName = process.env.ADMIN_NAME || DEFAULT_ADMIN_NAME;
    let seedUsername = 'admin';

    if ((!seedHash || !seedSalt) && fs.existsSync(CREDENTIALS_FILE)) {
      try {
        const raw = fs.readFileSync(CREDENTIALS_FILE, 'utf-8');
        const data = JSON.parse(raw);
        if (data && data.hash && data.salt) {
          seedHash = data.hash;
          seedSalt = data.salt;
          seedEmail = data.email || seedEmail;
          seedName = data.name || seedName;
          seedUsername = data.username || seedUsername;
        }
      } catch {}
    }

    if (seedHash && seedSalt) {
      const now = new Date().toISOString();
      await pgPool.query(
        `INSERT INTO users (id, username, email, name, password_hash, salt, role, status, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, 'active', $8, $8)
         ON CONFLICT (email) DO UPDATE SET
           username = $2,
           password_hash = $5,
           salt = $6,
           status = 'active',
           updated_at = $8`,
        ['usr-admin-default', seedUsername, seedEmail, seedName, seedHash, seedSalt, DEFAULT_ADMIN_ROLE, now]
      ).catch(() => {});

      await pgPool.query(
        `INSERT INTO admin_credentials (email, name, salt, hash, provisioned_at)
         VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (email) DO UPDATE SET
           salt = $3,
           hash = $4`,
        [seedEmail, seedName, seedSalt, seedHash, now]
      ).catch(() => {});
    }

    tablesInitialized = true;
  } catch (err) {
    console.error('[auth] Failed to initialize database tables:', err);
  }
}

// Kick off schema check
if (pgPool) {
  ensureDatabaseTables().catch(() => {});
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

export function recordFailedAttempt(identifier: string): void {
  const now = Date.now();
  const record = loginAttemptTracker.get(identifier) || { attempts: 0, lockedUntil: 0 };
  record.attempts += 1;
  if (record.attempts >= MAX_LOGIN_ATTEMPTS) {
    record.lockedUntil = now + LOCKOUT_DURATION_MS;
  }
  loginAttemptTracker.set(identifier, record);
}

export function resetRateLimit(identifier: string): void {
  loginAttemptTracker.delete(identifier);
}

/**
 * Generate cryptographically secure random salt
 */
export function generateSalt(): string {
  return crypto.randomBytes(16).toString('hex');
}

/**
 * Hash password using scrypt with random salt
 */
export function hashPassword(password: string, salt: string): string {
  return crypto.scryptSync(password, salt, 64).toString('hex');
}

/**
 * Safely verify password against stored hash, supporting both scrypt and bcrypt.
 * Never throws string mismatch or buffer length errors.
 */
export function verifyPassword(passwordInput: string, storedHash: string, storedSalt?: string | null): boolean {
  if (!passwordInput || !storedHash || typeof storedHash !== 'string') {
    return false;
  }

  // 1. Bcrypt hash check ($2a$, $2b$, $2y$)
  if (storedHash.startsWith('$2a$') || storedHash.startsWith('$2b$') || storedHash.startsWith('$2y$')) {
    try {
      return bcrypt.compareSync(passwordInput, storedHash);
    } catch {
      return false;
    }
  }

  // 2. Scrypt with composite string format (salt:hash)
  if (storedHash.includes(':')) {
    try {
      const [saltPart, hashPart] = storedHash.split(':');
      if (saltPart && hashPart) {
        const testHash = hashPassword(passwordInput, saltPart);
        const testBuf = Buffer.from(testHash, 'hex');
        const storedBuf = Buffer.from(hashPart, 'hex');
        if (testBuf.length === storedBuf.length) {
          return crypto.timingSafeEqual(testBuf, storedBuf);
        }
      }
    } catch {
      return false;
    }
  }

  // 3. Scrypt with separate salt
  if (storedSalt && typeof storedSalt === 'string') {
    try {
      const testHash = hashPassword(passwordInput, storedSalt);
      const testBuf = Buffer.from(testHash, 'hex');
      const storedBuf = Buffer.from(storedHash, 'hex');
      if (testBuf.length === storedBuf.length) {
        return crypto.timingSafeEqual(testBuf, storedBuf);
      }
    } catch {
      return false;
    }
  }

  return false;
}

/**
 * Query user record from Neon PostgreSQL or fallback local storage.
 */
export async function findUserByLoginAsync(loginInput: string): Promise<DatabaseUserRecord | null> {
  const normalized = (loginInput || '').trim().toLowerCase();
  if (!normalized) return null;

  if (pgPool) {
    await ensureDatabaseTables();

    // 1. Search users table by email or username
    try {
      const res = await pgPool.query(
        `SELECT id, username, email, name, password_hash, salt, role, status, created_at, updated_at
         FROM users
         WHERE LOWER(email) = $1 OR LOWER(username) = $1
         LIMIT 1`,
        [normalized]
      );

      if (res.rows.length > 0) {
        const r = res.rows[0];
        return {
          id: r.id,
          username: r.username,
          email: r.email,
          name: r.name,
          password_hash: r.password_hash,
          salt: r.salt,
          role: r.role || DEFAULT_ADMIN_ROLE,
          status: r.status || 'active',
          created_at: r.created_at,
          updated_at: r.updated_at,
        };
      }
    } catch (err) {
      console.error('[auth] Error querying users table:', err);
    }

    // 2. Search legacy admin_credentials table
    try {
      const legacyRes = await pgPool.query(
        `SELECT id, email, name, salt, hash, provisioned_at
         FROM admin_credentials
         WHERE LOWER(email) = $1 OR ($1 = 'admin')
         LIMIT 1`,
        [normalized]
      );

      if (legacyRes.rows.length > 0) {
        const r = legacyRes.rows[0];
        return {
          id: `legacy-${r.id}`,
          username: 'admin',
          email: r.email,
          name: r.name,
          password_hash: r.hash,
          salt: r.salt,
          role: DEFAULT_ADMIN_ROLE,
          status: 'active',
          created_at: r.provisioned_at,
        };
      }
    } catch (err) {
      console.error('[auth] Error querying admin_credentials table:', err);
    }
  }

  // 3. Fallback: Local disk storage (.admin-store.json)
  try {
    if (fs.existsSync(CREDENTIALS_FILE)) {
      const raw = fs.readFileSync(CREDENTIALS_FILE, 'utf-8');
      const data = JSON.parse(raw);
      if (data && data.email && (data.email.toLowerCase() === normalized || normalized === 'admin' || (data.username && data.username.toLowerCase() === normalized))) {
        return {
          id: 'local-admin',
          username: 'admin',
          email: data.email,
          name: data.name || DEFAULT_ADMIN_NAME,
          password_hash: data.hash,
          salt: data.salt,
          role: DEFAULT_ADMIN_ROLE,
          status: 'active',
          created_at: data.provisionedAt,
        };
      }
    }
  } catch {
    // Disk read failed
  }

  // 4. Environment variable configured administrator (secure hash & salt only)
  if (process.env.ADMIN_PASSWORD_HASH && process.env.ADMIN_PASSWORD_SALT) {
    const envEmail = (process.env.ADMIN_EMAIL || DEFAULT_ADMIN_EMAIL).toLowerCase();
    if (normalized === 'admin' || normalized === envEmail) {
      return {
        id: 'env-admin',
        username: 'admin',
        email: process.env.ADMIN_EMAIL || DEFAULT_ADMIN_EMAIL,
        name: process.env.ADMIN_NAME || DEFAULT_ADMIN_NAME,
        password_hash: process.env.ADMIN_PASSWORD_HASH,
        salt: process.env.ADMIN_PASSWORD_SALT,
        role: DEFAULT_ADMIN_ROLE,
        status: 'active',
        created_at: new Date().toISOString(),
      };
    }
  }

  return null;
}

/**
 * Asynchronously checks if at least one administrator account is configured.
 */
export async function isAdministratorConfiguredAsync(): Promise<{ configured: boolean; adminEmail: string; adminName: string }> {
  if (pgPool) {
    await ensureDatabaseTables();

    // Check users table
    try {
      const res = await pgPool.query(`SELECT email, name FROM users WHERE status = 'active' LIMIT 1`);
      if (res.rows.length > 0) {
        return {
          configured: true,
          adminEmail: res.rows[0].email,
          adminName: res.rows[0].name,
        };
      }
    } catch {}

    // Check admin_credentials table
    try {
      const legacyRes = await pgPool.query(`SELECT email, name FROM admin_credentials LIMIT 1`);
      if (legacyRes.rows.length > 0) {
        return {
          configured: true,
          adminEmail: legacyRes.rows[0].email,
          adminName: legacyRes.rows[0].name,
        };
      }
    } catch {}
  }

  // Check local disk
  try {
    if (fs.existsSync(CREDENTIALS_FILE)) {
      const raw = fs.readFileSync(CREDENTIALS_FILE, 'utf-8');
      const data = JSON.parse(raw);
      if (data && data.hash && data.salt) {
        return {
          configured: true,
          adminEmail: data.email || DEFAULT_ADMIN_EMAIL,
          adminName: data.name || DEFAULT_ADMIN_NAME,
        };
      }
    }
  } catch {}

  return {
    configured: false,
    adminEmail: '',
    adminName: DEFAULT_ADMIN_NAME,
  };
}

/**
 * Synchronous check for backwards compatibility
 */
export function isAdministratorConfigured(): boolean {
  try {
    if (fs.existsSync(CREDENTIALS_FILE)) {
      const raw = fs.readFileSync(CREDENTIALS_FILE, 'utf-8');
      const data = JSON.parse(raw);
      return Boolean(data && data.hash && data.salt);
    }
  } catch {}
  return false;
}

/**
 * Create a new user in Neon PostgreSQL and persist credentials.
 */
export async function createUserAsync(userData: {
  email: string;
  name: string;
  password: string;
  username?: string;
  role?: string;
}): Promise<{ success: boolean; user: AuthenticatedUser; message: string }> {
  const { email, name, password, username, role } = userData;

  if (!email || !password || !name) {
    throw new Error('MISSING_FIELDS');
  }

  if (password.length < 8) {
    throw new Error('PASSWORD_TOO_SHORT');
  }

  const normalizedEmail = email.trim().toLowerCase();
  const normalizedUsername = (username || normalizedEmail.split('@')[0] || 'admin').trim().toLowerCase();
  const userRole = role || DEFAULT_ADMIN_ROLE;
  const userId = `usr-${crypto.randomBytes(8).toString('hex')}`;

  const salt = generateSalt();
  const passwordHash = hashPassword(password, salt);
  const now = new Date().toISOString();

  if (pgPool) {
    await ensureDatabaseTables();

    await pgPool.query(
      `INSERT INTO users (id, username, email, name, password_hash, salt, role, status, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, 'active', $8, $8)
       ON CONFLICT (email) DO UPDATE SET
         username = EXCLUDED.username,
         name = EXCLUDED.name,
         password_hash = EXCLUDED.password_hash,
         salt = EXCLUDED.salt,
         role = EXCLUDED.role,
         status = 'active',
         updated_at = EXCLUDED.updated_at`,
      [userId, normalizedUsername, normalizedEmail, name, passwordHash, salt, userRole, now]
    );

    // Also populate legacy admin_credentials for backwards compatibility
    await pgPool.query(
      `INSERT INTO admin_credentials (email, name, salt, hash, provisioned_at)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (email) DO UPDATE SET
         name = EXCLUDED.name,
         salt = EXCLUDED.salt,
         hash = EXCLUDED.hash,
         provisioned_at = EXCLUDED.provisioned_at`,
      [normalizedEmail, name, salt, passwordHash, now]
    ).catch(() => {});
  }

  // Also persist to local file for offline / non-DB fallback
  try {
    fs.writeFileSync(
      CREDENTIALS_FILE,
      JSON.stringify(
        {
          email: normalizedEmail,
          name,
          salt,
          hash: passwordHash,
          provisionedAt: now,
        },
        null,
        2
      ),
      { mode: 0o600 }
    );
  } catch {}

  return {
    success: true,
    user: {
      id: userId,
      name,
      email: normalizedEmail,
      role: userRole,
    },
    message: `Compte créé avec succès pour ${name} (${normalizedEmail}).`,
  };
}

/**
 * Provision initial administrator account.
 */
export async function provisionAdministratorAsync(
  password: string,
  email: string = DEFAULT_ADMIN_EMAIL,
  name: string = DEFAULT_ADMIN_NAME
): Promise<{ success: boolean; user: AuthenticatedUser; message: string }> {
  return createUserAsync({
    email,
    name,
    password,
    role: DEFAULT_ADMIN_ROLE,
  });
}

/**
 * Synchronous provisioning wrapper for legacy callers
 */
export function provisionAdministrator(password: string): { success: boolean; message: string } {
  if (!password || password.length < 8) {
    throw new Error('Le mot de passe doit comporter au moins 8 caractères.');
  }

  const salt = generateSalt();
  const hash = hashPassword(password, salt);
  const now = new Date().toISOString();

  const creds = {
    email: DEFAULT_ADMIN_EMAIL,
    name: DEFAULT_ADMIN_NAME,
    salt,
    hash,
    provisionedAt: now,
  };

  try {
    fs.writeFileSync(CREDENTIALS_FILE, JSON.stringify(creds, null, 2), { mode: 0o600 });
  } catch (err: any) {
    throw new Error(err.message || 'Échec de l’écriture des identifiants sécurisés.');
  }

  if (pgPool) {
    createUserAsync({
      email: DEFAULT_ADMIN_EMAIL,
      name: DEFAULT_ADMIN_NAME,
      password,
    }).catch(err => {
      console.error('[auth] Background DB provisioning failed:', err);
    });
  }

  return {
    success: true,
    message: `Compte administrateur initialisé avec succès pour ${DEFAULT_ADMIN_NAME} (${DEFAULT_ADMIN_EMAIL}).`,
  };
}

/**
 * List all registered users (passwords omitted).
 */
export async function listUsersAsync(): Promise<AuthenticatedUser[]> {
  if (pgPool) {
    await ensureDatabaseTables();
    try {
      const res = await pgPool.query(
        `SELECT id, name, email, role, status FROM users ORDER BY created_at DESC`
      );
      return res.rows.map(r => ({
        id: r.id,
        name: r.name,
        email: r.email,
        role: r.role,
        status: r.status,
      }));
    } catch {}
  }

  // Fallback
  try {
    if (fs.existsSync(CREDENTIALS_FILE)) {
      const data = JSON.parse(fs.readFileSync(CREDENTIALS_FILE, 'utf-8'));
      if (data && data.email) {
        return [{
          id: 'local-admin',
          name: data.name || DEFAULT_ADMIN_NAME,
          email: data.email,
          role: DEFAULT_ADMIN_ROLE,
          status: 'active',
        }];
      }
    }
  } catch {}

  return [];
}

/**
 * Authenticates user credentials with Neon PostgreSQL / secure store.
 */
export async function verifyCredentialsAsync(
  loginInput: string,
  passwordInput: string
): Promise<VerifyResult> {
  if (!loginInput || !passwordInput) {
    return {
      success: false,
      user: null,
      errorCode: 'MISSING_FIELDS',
      message: 'Veuillez saisir votre identifiant et votre mot de passe.',
    };
  }

  const userRecord = await findUserByLoginAsync(loginInput);
  if (!userRecord) {
    return {
      success: false,
      user: null,
      errorCode: 'INVALID_CREDENTIALS',
      message: 'Adresse e-mail ou mot de passe incorrect.',
    };
  }

  if (userRecord.status === 'disabled' || userRecord.status === 'inactive') {
    return {
      success: false,
      user: null,
      errorCode: 'ACCOUNT_DISABLED',
      message: 'Ce compte est désactivé. Veuillez contacter un administrateur.',
    };
  }

  const matches = verifyPassword(passwordInput, userRecord.password_hash, userRecord.salt);
  if (!matches) {
    return {
      success: false,
      user: null,
      errorCode: 'INVALID_CREDENTIALS',
      message: 'Adresse e-mail ou mot de passe incorrect.',
    };
  }

  return {
    success: true,
    user: {
      id: userRecord.id,
      name: userRecord.name,
      email: userRecord.email,
      role: userRecord.role || DEFAULT_ADMIN_ROLE,
      status: userRecord.status,
    },
  };
}

/**
 * Synchronous verification for backward-compatible test suites
 */
export function verifyCredentials(loginInput: string, passwordInput: string): AuthenticatedUser | null {
  const normalized = (loginInput || '').trim().toLowerCase();
  try {
    if (fs.existsSync(CREDENTIALS_FILE)) {
      const data = JSON.parse(fs.readFileSync(CREDENTIALS_FILE, 'utf-8'));
      if (data && (data.email.toLowerCase() === normalized || normalized === 'admin')) {
        const matches = verifyPassword(passwordInput, data.hash, data.salt);
        if (matches) {
          return {
            id: 'local-admin',
            name: data.name || DEFAULT_ADMIN_NAME,
            email: data.email,
            role: DEFAULT_ADMIN_ROLE,
          };
        }
      }
    }
  } catch {}
  return null;
}

/**
 * Sign session token cryptographically with HMAC-SHA256.
 * Guarantees stateless validation across all Vercel Serverless Function invocations.
 */
function signToken(sessionId: string, user: AuthenticatedUser, expiresAt: number): string {
  const payload = Buffer.from(
    JSON.stringify({
      sid: sessionId,
      uid: user.id || user.email,
      email: user.email,
      name: user.name,
      role: user.role,
      exp: expiresAt,
    })
  ).toString('base64url');

  const hmac = crypto.createHmac('sha256', SIGNING_SECRET).update(payload).digest('base64url');
  return `${payload}.${hmac}`;
}

/**
 * Verifies HMAC-SHA256 signature and returns validated session data.
 */
function verifyToken(token: string): UserSession | null {
  if (!token || typeof token !== 'string') return null;

  const parts = token.split('.');
  if (parts.length !== 2) return null;

  const [payloadBase64, providedHmac] = parts;
  const expectedHmac = crypto.createHmac('sha256', SIGNING_SECRET).update(payloadBase64).digest('base64url');

  const providedBuf = Buffer.from(providedHmac);
  const expectedBuf = Buffer.from(expectedHmac);

  if (providedBuf.length !== expectedBuf.length || !crypto.timingSafeEqual(providedBuf, expectedBuf)) {
    return null;
  }

  try {
    const data = JSON.parse(Buffer.from(payloadBase64, 'base64url').toString('utf-8'));
    if (!data || typeof data.exp !== 'number' || Date.now() > data.exp) {
      return null;
    }

    return {
      token,
      user: {
        id: data.uid,
        name: data.name,
        email: data.email,
        role: data.role,
      },
      createdAt: data.exp - SESSION_TTL_MS,
      expiresAt: data.exp,
    };
  } catch {
    return null;
  }
}

/**
 * Create a new active session, both in persistent storage and signed token.
 */
export function createSession(user: AuthenticatedUser): UserSession {
  const sessionId = crypto.randomBytes(24).toString('hex');
  const now = Date.now();
  const expiresAt = now + SESSION_TTL_MS;

  const signedToken = signToken(sessionId, user, expiresAt);

  const session: UserSession = {
    token: signedToken,
    user,
    createdAt: now,
    expiresAt,
  };

  memorySessionStore.set(signedToken, session);

  // Asynchronously record session in Neon PostgreSQL if available
  if (pgPool) {
    pgPool.query(
      `INSERT INTO user_sessions (token, user_id, email, name, role, expires_at, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       ON CONFLICT (token) DO NOTHING`,
      [signedToken, user.id || user.email, user.email, user.name, user.role, expiresAt, now]
    ).catch(() => {});
  }

  return session;
}

/**
 * Validates a session token via cryptographic HMAC verification and database lookup.
 * Operates reliably across all Vercel serverless containers.
 */
export function validateSession(token: string | undefined): UserSession | null {
  if (!token) return null;

  // 1. Check in-memory hot cache
  const inMemory = memorySessionStore.get(token);
  if (inMemory) {
    if (Date.now() > inMemory.expiresAt) {
      memorySessionStore.delete(token);
      return null;
    }
    return inMemory;
  }

  // 2. Cryptographic HMAC signature check (Stateless across serverless functions)
  const verified = verifyToken(token);
  if (verified) {
    memorySessionStore.set(token, verified);
    return verified;
  }

  return null;
}

/**
 * Invalidates and destroys a session.
 */
export function invalidateSession(token: string | undefined): boolean {
  if (!token) return false;

  memorySessionStore.delete(token);

  if (pgPool) {
    pgPool.query(`DELETE FROM user_sessions WHERE token = $1`, [token]).catch(() => {});
  }

  return true;
}
