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
import bcrypt from 'bcryptjs';
import {
  ensureRlsOnceOn,
  executeDb,
  getDatabaseUrl,
  getDualDbManager,
  hasAnyDatabaseConfigured,
  runInitOnceOn,
} from './db.ts';
import { ensureAuthTablesOn, type DbClientLike } from './dbSchema.ts';
import { recordMutationAndSync } from './dbReplication.ts';
import { isOutageError, type DbRole } from './dbFailover.ts';
import {
  classifyDbError,
  DatabaseUnavailableError,
  sanitizeDbErrorMessage,
} from './dbConfig.ts';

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
  avatarUrl?: string;
}

export interface UserSession {
  token: string;
  refreshToken?: string;
  sessionId?: string;
  user: AuthenticatedUser;
  createdAt: number;
  expiresAt: number;
  refreshExpiresAt?: number;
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
  avatar_url?: string | null;
  avatarUrl?: string | null;
  created_at?: string;
  updated_at?: string;
}

export interface VerifyResult {
  success: boolean;
  user: AuthenticatedUser | null;
  errorCode?:
    | 'INVALID_CREDENTIALS'
    | 'ACCOUNT_DISABLED'
    | 'SERVER_ERROR'
    | 'DATABASE_QUOTA_EXCEEDED'
    | 'DATABASE_UNAVAILABLE'
    | 'ALL_DATABASES_UNAVAILABLE'
    | 'MISSING_FIELDS';
  message?: string;
}

export const DEFAULT_ADMIN_EMAIL = 'odak.pedago.assistance@gmail.com';
export const DEFAULT_ADMIN_NAME = 'ODAK Pedago';
export const DEFAULT_ADMIN_ROLE = 'Administrateur';

// Access session TTL: 7 days; Persistent refresh TTL: 365 days (sliding renewal on activity; only cleared on explicit logout)
export const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const REFRESH_SESSION_TTL_MS = 365 * 24 * 60 * 60 * 1000;

// Rate limiting store: identifier -> { attempts: number, lockedUntil: number }
const loginAttemptTracker = new Map<string, { attempts: number; lockedUntil: number }>();
const MAX_LOGIN_ATTEMPTS = 5;
const LOCKOUT_DURATION_MS = 15 * 60 * 1000; // 15 minutes

// In-memory hot cache for active sessions and explicitly revoked session IDs
const memorySessionStore = new Map<string, UserSession>();
const revokedSessionIds = new Set<string>();
const MAX_REVOKED_CACHE = 5000;

function markSessionRevokedInMemory(sessionId: string | undefined): void {
  if (!sessionId) return;
  if (revokedSessionIds.size >= MAX_REVOKED_CACHE) {
    const oldest = revokedSessionIds.values().next().value;
    if (oldest) revokedSessionIds.delete(oldest);
  }
  revokedSessionIds.add(sessionId);
}

// Secret key resolution for HMAC token signing:
// Prefers explicit SESSION_SECRET; accepts PREVIOUS_SESSION_SECRET (and DATABASE_URL-derived
// legacy key) for verification so Vercel env drift never invalidates valid sessions silently.
const EPHEMERAL_FALLBACK_SECRET = crypto.randomBytes(32).toString('hex');

function getActiveSigningSecret(): string {
  const explicit = process.env.SESSION_SECRET?.trim();
  if (explicit) return explicit;
  const dbUrl = getDatabaseUrl();
  if (dbUrl) {
    return crypto.createHash('sha256').update(`${dbUrl}::odak-session-hmac-v1`).digest('hex');
  }
  return EPHEMERAL_FALLBACK_SECRET;
}

function getVerificationSigningSecrets(): string[] {
  const secrets: string[] = [];
  const add = (val: string | undefined) => {
    const clean = val?.trim();
    if (clean && !secrets.includes(clean)) secrets.push(clean);
  };
  add(process.env.SESSION_SECRET);
  add(process.env.PREVIOUS_SESSION_SECRET);
  const dbUrl = getDatabaseUrl();
  if (dbUrl) {
    add(crypto.createHash('sha256').update(`${dbUrl}::odak-session-hmac-v1`).digest('hex'));
  }
  const legacyNeonUrl = (process.env.DATABASE_URL || '').trim();
  if (legacyNeonUrl && legacyNeonUrl !== dbUrl) {
    add(crypto.createHash('sha256').update(`${legacyNeonUrl}::odak-session-hmac-v1`).digest('hex'));
  }
  add(EPHEMERAL_FALLBACK_SECRET);
  return secrets;
}

async function ensureAuthTablesOnRole(pool: DbClientLike, role: DbRole): Promise<void> {
  await runInitOnceOn(role, pool, 'auth_tables', async (db) => {
    await ensureAuthTablesOn(db);
    await ensureRlsOnceOn(role, db, ['users', 'user_sessions', 'admin_credentials']);

    // Synchronize configured administrator hash from store or environment into PostgreSQL (primary only)
    if (role === 'primary') {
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
        await db.query(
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

        await db.query(
          `INSERT INTO admin_credentials (email, name, salt, hash, provisioned_at)
           VALUES ($1, $2, $3, $4, $5)
           ON CONFLICT (email) DO UPDATE SET
             salt = $3,
             hash = $4`,
          [seedEmail, seedName, seedSalt, seedHash, now]
        ).catch(() => {});
      }
    }
  }).catch((err) => {
    if (isOutageError(err)) throw err;
    console.error(`[auth:${role}] Failed to initialize database tables:`, sanitizeDbErrorMessage(err));
  });
}

/**
 * Initializes database schemas (users, user_sessions, admin_credentials) on the active PostgreSQL database.
 */
export async function ensureDatabaseTables(): Promise<void> {
  if (!hasAnyDatabaseConfigured()) return;
  const role = getDualDbManager().getActiveRole();
  if (role === 'none') return;
  const pool = getDualDbManager().getPool(role);
  if (!pool) return;
  await ensureAuthTablesOnRole(pool, role);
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

  const cleanHash = storedHash.trim();
  const cleanSalt = typeof storedSalt === 'string' ? storedSalt.trim() : null;
  if (!cleanHash) return false;

  // 1. Bcrypt hash check ($2a$, $2b$, $2y$)
  if (cleanHash.startsWith('$2a$') || cleanHash.startsWith('$2b$') || cleanHash.startsWith('$2y$')) {
    try {
      return bcrypt.compareSync(passwordInput, cleanHash);
    } catch {
      return false;
    }
  }

  // 2. Scrypt with composite string format (salt:hash)
  if (cleanHash.includes(':')) {
    try {
      const sepIdx = cleanHash.indexOf(':');
      const saltPart = cleanHash.slice(0, sepIdx).trim();
      const hashPart = cleanHash.slice(sepIdx + 1).trim().toLowerCase();
      if (saltPart && hashPart) {
        const testHash = hashPassword(passwordInput, saltPart).toLowerCase();
        const testBuf = Buffer.from(testHash, 'hex');
        const storedBuf = Buffer.from(hashPart, 'hex');
        if (testBuf.length > 0 && testBuf.length === storedBuf.length) {
          return crypto.timingSafeEqual(testBuf, storedBuf);
        }
      }
    } catch {
      return false;
    }
  }

  // 3. Scrypt with separate salt
  if (cleanSalt) {
    try {
      const testHash = hashPassword(passwordInput, cleanSalt).toLowerCase();
      const testBuf = Buffer.from(testHash, 'hex');
      const storedBuf = Buffer.from(cleanHash.toLowerCase(), 'hex');
      if (testBuf.length > 0 && testBuf.length === storedBuf.length) {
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
interface UserLookupOutcome {
  user: DatabaseUserRecord | null;
  dbOutage: DatabaseUnavailableError | null;
}

async function findUserByLoginInternalAsync(loginInput: string): Promise<UserLookupOutcome> {
  const normalized = (loginInput || '').trim().toLowerCase();
  if (!normalized) return { user: null, dbOutage: null };

  let lastDbOutage: DatabaseUnavailableError | null = null;

  if (hasAnyDatabaseConfigured()) {
    // 1. Search users table by email or username (never select password secrets into logs)
    try {
      const { result: found } = await executeDb('auth.find_user', async (pool, role) => {
        await ensureAuthTablesOnRole(pool, role);
        try {
          const res = await pool.query(
            `SELECT id, username, email, name, password_hash, salt, role, status, avatar_url, created_at, updated_at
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
              avatar_url: r.avatar_url ?? null,
              avatarUrl: r.avatar_url ?? undefined,
              created_at: r.created_at,
              updated_at: r.updated_at,
            } as DatabaseUserRecord;
          }
        } catch (queryErr: any) {
          // Databases created before the avatar_url migration: retry without the column.
          if (!/avatar_url/i.test(String(queryErr?.message || ''))) throw queryErr;
          const res = await pool.query(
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
            } as DatabaseUserRecord;
          }
        }
        return null;
      });
      if (found) return { user: found, dbOutage: null };
    } catch (err) {
      console.error('[auth] Error querying users table:', sanitizeDbErrorMessage(err));
      const classified = classifyDbError(err);
      if (err instanceof DatabaseUnavailableError) {
        lastDbOutage = err;
      } else if (classified.isOutage || isOutageError(err)) {
        lastDbOutage = new DatabaseUnavailableError(
          classified.isQuota
            ? 'DATABASE_QUOTA_EXCEEDED'
            : classified.code === 'ALL_DATABASES_UNAVAILABLE'
              ? 'ALL_DATABASES_UNAVAILABLE'
              : 'DATABASE_UNAVAILABLE',
          classified.message,
          classified.isQuota
        );
      }
    }

    // 2. Search legacy admin_credentials table (only if active DB did not just report a hard outage)
    if (!lastDbOutage) {
      try {
        const { result: legacy } = await executeDb('auth.find_legacy_admin', async (pool, role) => {
          await ensureAuthTablesOnRole(pool, role);
          const legacyRes = await pool.query(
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
            } as DatabaseUserRecord;
          }
          return null;
        });
        if (legacy) return { user: legacy, dbOutage: null };
      } catch (err) {
        console.error('[auth] Error querying admin_credentials table:', sanitizeDbErrorMessage(err));
        const classified = classifyDbError(err);
        if (err instanceof DatabaseUnavailableError) {
          lastDbOutage = err;
        } else if (classified.isOutage || isOutageError(err)) {
          lastDbOutage = new DatabaseUnavailableError(
            classified.isQuota
              ? 'DATABASE_QUOTA_EXCEEDED'
              : classified.code === 'ALL_DATABASES_UNAVAILABLE'
                ? 'ALL_DATABASES_UNAVAILABLE'
                : 'DATABASE_UNAVAILABLE',
            classified.message,
            classified.isQuota
          );
        }
      }
    }
  }

  // 3. Fallback: Local disk storage (.admin-store.json)
  try {
    if (fs.existsSync(CREDENTIALS_FILE)) {
      const raw = fs.readFileSync(CREDENTIALS_FILE, 'utf-8');
      const data = JSON.parse(raw);
      if (data && data.email && (data.email.toLowerCase() === normalized || normalized === 'admin' || (data.username && data.username.toLowerCase() === normalized))) {
        return {
          user: {
            id: 'local-admin',
            username: 'admin',
            email: data.email,
            name: data.name || DEFAULT_ADMIN_NAME,
            password_hash: data.hash,
            salt: data.salt,
            role: DEFAULT_ADMIN_ROLE,
            status: 'active',
            created_at: data.provisionedAt,
          },
          dbOutage: null,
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
        user: {
          id: 'env-admin',
          username: 'admin',
          email: process.env.ADMIN_EMAIL || DEFAULT_ADMIN_EMAIL,
          name: process.env.ADMIN_NAME || DEFAULT_ADMIN_NAME,
          password_hash: process.env.ADMIN_PASSWORD_HASH,
          salt: process.env.ADMIN_PASSWORD_SALT,
          role: DEFAULT_ADMIN_ROLE,
          status: 'active',
          created_at: new Date().toISOString(),
        },
        dbOutage: null,
      };
    }
  }

  return { user: null, dbOutage: lastDbOutage };
}

/**
 * Query user record from Neon PostgreSQL (or verified secondary) or fallback local storage.
 */
export async function findUserByLoginAsync(loginInput: string): Promise<DatabaseUserRecord | null> {
  const { user } = await findUserByLoginInternalAsync(loginInput);
  return user;
}

/**
 * Asynchronously checks if at least one administrator account is configured.
 * Throws DatabaseUnavailableError when a configured DB is unreachable/quota-blocked
 * so callers never falsely display the initial setup screen during an outage.
 */
export async function isAdministratorConfiguredAsync(): Promise<{ configured: boolean; adminEmail: string; adminName: string }> {
  if (hasAnyDatabaseConfigured()) {
    try {
      const { result } = await executeDb('auth.is_configured', async (pool, role) => {
        await ensureAuthTablesOnRole(pool, role);
        let queryError: unknown = null;
        try {
          const res = await pool.query(`SELECT email, name FROM users WHERE status = 'active' LIMIT 1`);
          if (res.rows.length > 0) {
            return {
              configured: true,
              adminEmail: res.rows[0].email,
              adminName: res.rows[0].name,
            };
          }
        } catch (err) {
          if (isOutageError(err)) throw err;
          queryError = err;
        }
        try {
          const legacyRes = await pool.query(`SELECT email, name FROM admin_credentials LIMIT 1`);
          if (legacyRes.rows.length > 0) {
            return {
              configured: true,
              adminEmail: legacyRes.rows[0].email,
              adminName: legacyRes.rows[0].name,
            };
          }
        } catch (err) {
          if (isOutageError(err)) throw err;
          if (queryError) throw queryError;
          throw err;
        }
        if (queryError) throw queryError;
        return null;
      });
      if (result) return result;
    } catch (err) {
      const classified = classifyDbError(err);
      if (err instanceof DatabaseUnavailableError) throw err;
      if (classified.isOutage || isOutageError(err)) {
        throw new DatabaseUnavailableError(
          classified.isQuota
            ? 'DATABASE_QUOTA_EXCEEDED'
            : classified.code === 'ALL_DATABASES_UNAVAILABLE'
              ? 'ALL_DATABASES_UNAVAILABLE'
              : 'DATABASE_UNAVAILABLE',
          classified.message,
          classified.isQuota
        );
      }
      throw new DatabaseUnavailableError(
        'DATABASE_UNAVAILABLE',
        'Impossible de vérifier le compte administrateur dans la base de données.'
      );
    }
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

  if (process.env.ADMIN_PASSWORD_HASH && process.env.ADMIN_PASSWORD_SALT) {
    return {
      configured: true,
      adminEmail: process.env.ADMIN_EMAIL || DEFAULT_ADMIN_EMAIL,
      adminName: process.env.ADMIN_NAME || DEFAULT_ADMIN_NAME,
    };
  }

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

  if (hasAnyDatabaseConfigured()) {
    const { role: writtenRole } = await executeDb('auth.create_user', async (pool, role) => {
      await ensureAuthTablesOnRole(pool, role);
      await pool.query(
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
      await pool.query(
        `INSERT INTO admin_credentials (email, name, salt, hash, provisioned_at)
         VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (email) DO UPDATE SET
           name = EXCLUDED.name,
           salt = EXCLUDED.salt,
           hash = EXCLUDED.hash,
           provisioned_at = EXCLUDED.provisioned_at`,
        [normalizedEmail, name, salt, passwordHash, now]
      ).catch(() => {});
    });

    const ts = Date.parse(now) || Date.now();
    await recordMutationAndSync(getDualDbManager(), writtenRole, {
      tableName: 'users',
      recordKey: normalizedEmail,
      operation: 'UPSERT',
      payload: {
        id: userId,
        username: normalizedUsername,
        email: normalizedEmail,
        name,
        password_hash: passwordHash,
        salt,
        role: userRole,
        status: 'active',
        avatar_url: null,
        created_at: now,
        updated_at: now,
      },
      updatedAtTs: ts,
    });
    await recordMutationAndSync(getDualDbManager(), writtenRole, {
      tableName: 'admin_credentials',
      recordKey: normalizedEmail,
      operation: 'UPSERT',
      payload: { email: normalizedEmail, name, salt, hash: passwordHash, provisioned_at: now },
      updatedAtTs: ts,
    });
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
    username: 'admin',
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

  if (hasAnyDatabaseConfigured()) {
    createUserAsync({
      email: DEFAULT_ADMIN_EMAIL,
      name: DEFAULT_ADMIN_NAME,
      password,
    }).catch(err => {
      console.error('[auth] Background DB provisioning failed:', sanitizeDbErrorMessage(err));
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
  if (hasAnyDatabaseConfigured()) {
    try {
      const { result } = await executeDb('auth.list_users', async (pool, role) => {
        await ensureAuthTablesOnRole(pool, role);
        // Password secrets are never selected here: password_hash/salt stay out of listings.
        try {
          const res = await pool.query(
            `SELECT id, name, email, role, status, avatar_url FROM users ORDER BY created_at DESC`
          );
          return res.rows.map(r => ({
            id: r.id,
            name: r.name,
            email: r.email,
            role: r.role,
            status: r.status,
            avatarUrl: r.avatar_url ?? undefined,
          }));
        } catch (err: any) {
          if (!/avatar_url/i.test(String(err?.message || ''))) throw err;
          const res = await pool.query(
            `SELECT id, name, email, role, status FROM users ORDER BY created_at DESC`
          );
          return res.rows.map(r => ({
            id: r.id,
            name: r.name,
            email: r.email,
            role: r.role,
            status: r.status,
          }));
        }
      });
      return result;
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

  const { user: userRecord, dbOutage } = await findUserByLoginInternalAsync(loginInput);
  if (!userRecord) {
    if (dbOutage) {
      return {
        success: false,
        user: null,
        errorCode: dbOutage.code,
        message:
          dbOutage.message ||
          (dbOutage.isQuota
            ? 'Le quota de transfert de la base de données est dépassé. Connexion momentanément impossible.'
            : 'La base de données d’authentification est momentanément indisponible. Réessayez dans quelques instants.'),
      };
    }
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
      avatarUrl: userRecord.avatarUrl ?? undefined,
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

interface SignedTokenClaims {
  sid: string;
  typ?: 'access' | 'refresh';
  uid?: string;
  email: string;
  name: string;
  role: string;
  iat?: number;
  exp: number;
}

/**
 * Sign session or refresh token cryptographically with HMAC-SHA256.
 * Guarantees stateless validation across all Vercel Serverless Function invocations.
 */
function signToken(
  sessionId: string,
  user: AuthenticatedUser,
  expiresAt: number,
  typ: 'access' | 'refresh' = 'access',
  createdAt = Date.now()
): string {
  const payload = Buffer.from(
    JSON.stringify({
      sid: sessionId,
      typ,
      uid: user.id || user.email,
      email: user.email,
      name: user.name,
      role: user.role,
      iat: createdAt,
      exp: expiresAt,
    })
  ).toString('base64url');

  const hmac = crypto.createHmac('sha256', getActiveSigningSecret()).update(payload).digest('base64url');
  return `${payload}.${hmac}`;
}

function decodeVerifiedClaims(token: string | undefined): SignedTokenClaims | null {
  if (!token || typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 2) return null;

  const [payloadBase64, providedHmac] = parts;
  const providedBuf = Buffer.from(providedHmac);

  let signatureValid = false;
  for (const secret of getVerificationSigningSecrets()) {
    const expectedHmac = crypto.createHmac('sha256', secret).update(payloadBase64).digest('base64url');
    const expectedBuf = Buffer.from(expectedHmac);
    if (providedBuf.length === expectedBuf.length && crypto.timingSafeEqual(providedBuf, expectedBuf)) {
      signatureValid = true;
      break;
    }
  }
  if (!signatureValid) {
    return null;
  }

  try {
    const data = JSON.parse(Buffer.from(payloadBase64, 'base64url').toString('utf-8')) as SignedTokenClaims;
    if (!data || typeof data.exp !== 'number' || typeof data.email !== 'string') {
      return null;
    }
    return data;
  } catch {
    return null;
  }
}

/**
 * Verifies HMAC-SHA256 signature and returns validated access session data.
 */
function verifyToken(token: string): UserSession | null {
  const data = decodeVerifiedClaims(token);
  if (!data) return null;
  if (data.typ === 'refresh') return null;
  if (data.sid && revokedSessionIds.has(data.sid)) return null;
  if (Date.now() > data.exp) return null;

  return {
    token,
    sessionId: data.sid,
    user: {
      id: data.uid,
      name: data.name,
      email: data.email,
      role: data.role,
    },
    createdAt: typeof data.iat === 'number' ? data.iat : data.exp - SESSION_TTL_MS,
    expiresAt: data.exp,
  };
}

function persistSessionToDb(session: UserSession): Promise<void> {
  if (!hasAnyDatabaseConfigured()) return Promise.resolve();
  const payload = {
    token: session.token,
    session_id: session.sessionId || null,
    refresh_token: session.refreshToken || null,
    refresh_expires_at: session.refreshExpiresAt || null,
    revoked: false,
    user_id: session.user.id || session.user.email,
    email: session.user.email,
    name: session.user.name,
    role: session.user.role,
    expires_at: session.expiresAt,
    created_at: session.createdAt,
  };
  return executeDb('auth.persist_session', async (pool, role) => {
    await ensureAuthTablesOnRole(pool, role);
    await pool.query(
      `INSERT INTO user_sessions (token, session_id, refresh_token, refresh_expires_at, revoked, user_id, email, name, role, expires_at, created_at)
       VALUES ($1, $2, $3, $4, FALSE, $5, $6, $7, $8, $9, $10)
       ON CONFLICT (token) DO UPDATE SET
         session_id = EXCLUDED.session_id,
         refresh_token = EXCLUDED.refresh_token,
         refresh_expires_at = EXCLUDED.refresh_expires_at,
         expires_at = EXCLUDED.expires_at,
         revoked = FALSE`,
      [
        payload.token,
        payload.session_id,
        payload.refresh_token,
        payload.refresh_expires_at,
        payload.user_id,
        payload.email,
        payload.name,
        payload.role,
        payload.expires_at,
        payload.created_at,
      ]
    );
  })
    .then(({ role }) =>
      recordMutationAndSync(getDualDbManager(), role, {
        tableName: 'user_sessions',
        recordKey: payload.token.slice(0, 80),
        operation: 'UPSERT',
        payload,
        updatedAtTs: session.createdAt,
      })
    )
    .then(() => undefined)
    .catch(() => undefined);
}

/**
 * Create a new active session with a long-lived refresh token.
 */
export function createSession(user: AuthenticatedUser, existingSessionId?: string): UserSession {
  const sessionId = existingSessionId || crypto.randomBytes(24).toString('hex');
  const now = Date.now();
  const expiresAt = now + SESSION_TTL_MS;
  const refreshExpiresAt = now + REFRESH_SESSION_TTL_MS;

  const signedToken = signToken(sessionId, user, expiresAt, 'access', now);
  const refreshToken = signToken(sessionId, user, refreshExpiresAt, 'refresh', now);

  const session: UserSession = {
    token: signedToken,
    refreshToken,
    sessionId,
    user,
    createdAt: now,
    expiresAt,
    refreshExpiresAt,
  };

  memorySessionStore.set(signedToken, session);
  void persistSessionToDb(session);

  return session;
}

export async function createSessionAsync(user: AuthenticatedUser, existingSessionId?: string): Promise<UserSession> {
  const sessionId = existingSessionId || crypto.randomBytes(24).toString('hex');
  const now = Date.now();
  const expiresAt = now + SESSION_TTL_MS;
  const refreshExpiresAt = now + REFRESH_SESSION_TTL_MS;

  const signedToken = signToken(sessionId, user, expiresAt, 'access', now);
  const refreshToken = signToken(sessionId, user, refreshExpiresAt, 'refresh', now);

  const session: UserSession = {
    token: signedToken,
    refreshToken,
    sessionId,
    user,
    createdAt: now,
    expiresAt,
    refreshExpiresAt,
  };

  memorySessionStore.set(signedToken, session);
  await persistSessionToDb(session);

  return session;
}

/**
 * Validates a session token via cryptographic HMAC verification and revocation checks.
 * Operates reliably across all Vercel serverless containers.
 */
export function validateSession(token: string | undefined): UserSession | null {
  if (!token) return null;

  const claims = decodeVerifiedClaims(token);
  if (claims?.sid && revokedSessionIds.has(claims.sid)) {
    memorySessionStore.delete(token);
    return null;
  }

  // 1. Check in-memory hot cache
  const inMemory = memorySessionStore.get(token);
  if (inMemory) {
    if (Date.now() > inMemory.expiresAt || (inMemory.sessionId && revokedSessionIds.has(inMemory.sessionId))) {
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

async function isSessionRevokedInDb(sessionId?: string, token?: string): Promise<boolean> {
  if (!hasAnyDatabaseConfigured() || (!sessionId && !token)) return false;
  try {
    const { result } = await executeDb('auth.check_revoked', async (pool, role) => {
      await ensureAuthTablesOnRole(pool, role);
      const res = await pool.query(
        `SELECT revoked FROM user_sessions
         WHERE ($1::text IS NOT NULL AND session_id = $1 AND revoked = TRUE)
            OR ($2::text IS NOT NULL AND (token = $2 OR refresh_token = $2) AND revoked = TRUE)
         LIMIT 1`,
        [sessionId || null, token || null]
      );
      return res.rows.length > 0;
    });
    if (result) {
      if (sessionId) markSessionRevokedInMemory(sessionId);
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

export async function validateSessionAsync(token: string | undefined): Promise<UserSession | null> {
  const session = validateSession(token);
  if (!session) return null;
  if (hasAnyDatabaseConfigured() && (await isSessionRevokedInDb(session.sessionId, token))) {
    if (token) memorySessionStore.delete(token);
    return null;
  }
  return session;
}

export type RefreshSessionResult =
  | { status: 'ok'; session: UserSession }
  | { status: 'invalid' }
  | { status: 'transient_error'; errorCode?: string; message?: string };

/**
 * Refreshes an active or recently-expired session using a valid persistent refresh token
 * (or a non-revoked access token within the refresh window). Never reports 'invalid'
 * on transient database connection errors so users are never signed out by blips.
 */
export async function refreshSessionAsync(input: {
  refreshToken?: string;
  accessToken?: string;
}): Promise<RefreshSessionResult> {
  const candidates = [
    { token: input.refreshToken, allowTypes: ['refresh'] as const },
    { token: input.accessToken, allowTypes: ['access', undefined] as const },
  ];

  let matchedClaims: SignedTokenClaims | null = null;
  let matchedRawToken: string | undefined;

  for (const cand of candidates) {
    if (!cand.token) continue;
    const claims = decodeVerifiedClaims(cand.token);
    if (!claims) continue;
    if (!(cand.allowTypes as readonly (string | undefined)[]).includes(claims.typ)) continue;
    const now = Date.now();
    if (claims.typ === 'refresh') {
      if (now > claims.exp) continue;
    } else {
      // Allow silent recovery of a signed access token within the refresh window
      // (as long as the session was not explicitly logged out/revoked).
      const issuedAt = typeof claims.iat === 'number' ? claims.iat : claims.exp - SESSION_TTL_MS;
      if (now > issuedAt + REFRESH_SESSION_TTL_MS) continue;
    }
    matchedClaims = claims;
    matchedRawToken = cand.token;
    break;
  }

  if (!matchedClaims) {
    return { status: 'invalid' };
  }

  if (matchedClaims.sid && revokedSessionIds.has(matchedClaims.sid)) {
    return { status: 'invalid' };
  }

  if (hasAnyDatabaseConfigured()) {
    try {
      const { result: isRevoked } = await executeDb('auth.refresh_revcheck', async (pool, role) => {
        await ensureAuthTablesOnRole(pool, role);
        const revCheck = await pool.query(
          `SELECT revoked FROM user_sessions
           WHERE ($1::text IS NOT NULL AND session_id = $1 AND revoked = TRUE)
              OR ($2::text IS NOT NULL AND (token = $2 OR refresh_token = $2) AND revoked = TRUE)
           LIMIT 1`,
          [matchedClaims!.sid || null, matchedRawToken || null]
        );
        return revCheck.rows.length > 0;
      });
      if (isRevoked) {
        markSessionRevokedInMemory(matchedClaims.sid);
        return { status: 'invalid' };
      }

      // Profile hydration is best-effort after revocation check succeeds —
      // never fail refresh purely because a secondary avatar/profile read blipped.
      const dbUser = await findUserByLoginAsync(matchedClaims.email).catch(() => null);
      if (dbUser && (dbUser.status === 'disabled' || dbUser.status === 'inactive')) {
        markSessionRevokedInMemory(matchedClaims.sid);
        return { status: 'invalid' };
      }
      const hydratedUser: AuthenticatedUser = dbUser
        ? {
            id: dbUser.id,
            name: dbUser.name,
            email: dbUser.email,
            role: dbUser.role || matchedClaims.role || DEFAULT_ADMIN_ROLE,
            status: dbUser.status,
            avatarUrl: dbUser.avatarUrl ?? undefined,
          }
        : {
            id: matchedClaims.uid,
            name: matchedClaims.name,
            email: matchedClaims.email,
            role: matchedClaims.role || DEFAULT_ADMIN_ROLE,
          };

      const fresh = await createSessionAsync(hydratedUser, matchedClaims.sid);
      return { status: 'ok', session: fresh };
    } catch (err) {
      const classified = classifyDbError(err);
      console.error('[auth] Transient DB error during session refresh:', sanitizeDbErrorMessage(err));
      return {
        status: 'transient_error',
        errorCode: classified.isQuota
          ? 'DATABASE_QUOTA_EXCEEDED'
          : classified.code === 'ALL_DATABASES_UNAVAILABLE'
            ? 'ALL_DATABASES_UNAVAILABLE'
            : 'SERVER_UNAVAILABLE',
        message: classified.isQuota
          ? 'Le quota de transfert de la base de données est dépassé. Votre session est conservée.'
          : 'La base de données est momentanément indisponible. Votre session est conservée.',
      };
    }
  }

  const fallbackUser: AuthenticatedUser = {
    id: matchedClaims.uid,
    name: matchedClaims.name,
    email: matchedClaims.email,
    role: matchedClaims.role || DEFAULT_ADMIN_ROLE,
  };
  const fresh = createSession(fallbackUser, matchedClaims.sid);
  return { status: 'ok', session: fresh };
}

/**
 * Re-attaches database-backed profile fields (avatar, status) to a session
 * user. Stateless HMAC tokens deliberately carry only id/name/email/role
 * (a data-URL avatar would blow up cookie/header limits), so after a cold
 * start or cross-instance validation the avatar would otherwise vanish on
 * refresh. Best-effort: never throws, returns the input user on any failure.
 */
export async function refreshSessionUserFromDb(user: AuthenticatedUser): Promise<AuthenticatedUser> {
  if (!user || user.avatarUrl || !hasAnyDatabaseConfigured()) return user;
  try {
    const id = (user.id || '').trim();
    const { result: row } = await executeDb('auth.refresh_user', async (pool) => {
      const res = id
        ? await pool.query(`SELECT avatar_url, status FROM users WHERE id = $1 LIMIT 1`, [id])
        : { rows: [] as Array<{ avatar_url?: string | null; status?: string }> };
      let found = res.rows[0] || null;
      if (!found && user.email) {
        const byEmail = await pool.query(`SELECT avatar_url, status FROM users WHERE email = $1 LIMIT 1`, [
          user.email.trim().toLowerCase(),
        ]);
        found = byEmail.rows[0] || null;
      }
      return found;
    });
    if (!row) return user;
    return {
      ...user,
      status: row.status || user.status,
      avatarUrl: row.avatar_url || undefined,
    };
  } catch {
    return user;
  }
}

async function revokeSessionInDb(
  token: string | undefined,
  refreshToken: string | undefined,
  sid: string | null
): Promise<void> {
  if (!hasAnyDatabaseConfigured()) return;
  const { role } = await executeDb('auth.revoke_session', async (pool, activeRole) => {
    await ensureAuthTablesOnRole(pool, activeRole);
    await pool.query(
      `UPDATE user_sessions SET revoked = TRUE
       WHERE ($1::text IS NOT NULL AND (token = $1 OR refresh_token = $1))
          OR ($2::text IS NOT NULL AND (token = $2 OR refresh_token = $2))
          OR ($3::text IS NOT NULL AND session_id = $3)`,
      [token || null, refreshToken || null, sid]
    );
  });
  await recordMutationAndSync(getDualDbManager(), role, {
    tableName: 'user_sessions',
    recordKey: sid || (token || refreshToken || 'unknown').slice(0, 80),
    operation: 'UPSERT',
    payload: {
      __opMode: 'revoke',
      token: token || null,
      refresh_token: refreshToken || null,
      session_id: sid,
    },
    updatedAtTs: Date.now(),
  });
}

/**
 * Invalidates and destroys a session (access + refresh tokens).
 */
export function invalidateSession(token: string | undefined, refreshToken?: string | undefined): boolean {
  if (!token && !refreshToken) return false;

  const claimsA = decodeVerifiedClaims(token);
  const claimsB = decodeVerifiedClaims(refreshToken);
  const sid = claimsA?.sid || claimsB?.sid || null;

  if (token) memorySessionStore.delete(token);
  if (sid) markSessionRevokedInMemory(sid);

  void revokeSessionInDb(token, refreshToken, sid).catch(() => {});
  return true;
}

export async function invalidateSessionAsync(
  token: string | undefined,
  refreshToken?: string | undefined
): Promise<boolean> {
  if (!token && !refreshToken) return false;

  const claimsA = decodeVerifiedClaims(token);
  const claimsB = decodeVerifiedClaims(refreshToken);
  const sid = claimsA?.sid || claimsB?.sid || null;

  if (token) memorySessionStore.delete(token);
  if (sid) markSessionRevokedInMemory(sid);

  await revokeSessionInDb(token, refreshToken, sid).catch(() => {});
  return true;
}

// ---------------------------------------------------------------------------
// Profile management & admin-gated account creation helpers (additive)
// ---------------------------------------------------------------------------

/**
 * Maximum total length (chars) accepted for an avatar data URL (~3MB
 * binary). The client downscales uploads to ≤1024px before sending, so even
 * very large originals fit. This is the ceiling the stack allows: the
 * ~4.5MB Vercel function payload limit binds every profile save — anything
 * larger is rejected by the platform before our code runs, and a bigger
 * stored avatar would be re-downloaded on every page load (auth session,
 * user directory). Display size is 16–64px, so this cap costs no visible
 * quality.
 */
export const PROFILE_AVATAR_MAX_LENGTH = 4194304;

/** Maximum length (chars) accepted for a display name. */
export const PROFILE_NAME_MAX_LENGTH = 80;

/** MIME types accepted for avatar data URLs. */
export const PROFILE_AVATAR_ALLOWED_MIME_TYPES = ['image/png', 'image/jpeg', 'image/webp'] as const;

const PROFILE_AVATAR_DATA_URL_PATTERN = /^data:(image\/(?:png|jpe?g|webp));base64,([A-Za-z0-9+/=]+)$/;

const EMAIL_FORMAT_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/**
 * Pure role gate: only the 'Administrateur' role may create user accounts.
 * Shared by the Express API (api/index.ts) and the Vercel route (api/users/route.ts)
 * so both servers enforce the identical rule.
 */
export function canManageUsers(role?: string | null): boolean {
  return role === DEFAULT_ADMIN_ROLE;
}

/** Pure email-format check shared by account-creation validation. */
export function isValidEmailFormat(email: string): boolean {
  return typeof email === 'string' && EMAIL_FORMAT_PATTERN.test(email.trim());
}

/**
 * Pure predicate for the duplicate-email conflict check.
 * Route handlers pre-check via findUserByLoginAsync(email) and return
 * 409 USER_EXISTS when this returns true (createUserAsync upserts on
 * conflict, so the pre-check is what surfaces the conflict instead of
 * silently overwriting the existing account).
 */
export function isEmailConflict(existingUser: unknown): boolean {
  return existingUser !== null && existingUser !== undefined;
}

/** Validates a display name; throws Error('PROFILE_NAME_INVALID') when invalid. */
export function validateProfileName(name: unknown): void {
  if (typeof name !== 'string' || name.trim().length === 0 || name.trim().length > PROFILE_NAME_MAX_LENGTH) {
    throw new Error('PROFILE_NAME_INVALID');
  }
}

/** Validates an avatar data URL; throws Error('PROFILE_AVATAR_INVALID') when invalid. */
export function validateAvatarDataUrl(avatarDataUrl: unknown): void {
  if (typeof avatarDataUrl !== 'string' || avatarDataUrl.length > PROFILE_AVATAR_MAX_LENGTH) {
    throw new Error('PROFILE_AVATAR_INVALID');
  }
  if (!PROFILE_AVATAR_DATA_URL_PATTERN.test(avatarDataUrl)) {
    throw new Error('PROFILE_AVATAR_INVALID');
  }
}

/** Validates a profile patch (name and/or avatar); throws PROFILE_* codes. */
export function validateProfilePatch(patch: { name?: unknown; avatarDataUrl?: unknown }): void {
  if (patch?.name !== undefined) validateProfileName(patch.name);
  if (patch?.avatarDataUrl !== undefined) validateAvatarDataUrl(patch.avatarDataUrl);
}

/**
 * Validates new-account input; throws MISSING_FIELDS, USER_EMAIL_INVALID,
 * PROFILE_NAME_INVALID or USER_PASSWORD_WEAK. Duplicate-email detection is
 * handled by callers via findUserByLoginAsync + isEmailConflict.
 */
export function validateCreateUserInput(input: { email?: unknown; name?: unknown; password?: unknown }): void {
  const { email, name, password } = input || {};
  if (typeof email !== 'string' || !email.trim() || typeof name !== 'string' || !name.trim() || typeof password !== 'string' || !password) {
    throw new Error('MISSING_FIELDS');
  }
  if (!isValidEmailFormat(email)) {
    throw new Error('USER_EMAIL_INVALID');
  }
  validateProfileName(name);
  if (password.length < 8) {
    throw new Error('USER_PASSWORD_WEAK');
  }
}

/**
 * Pure shape builder: validates a profile patch and returns the updated
 * AuthenticatedUser shape without touching the database. Used by
 * updateProfileAsync after the DB write and directly by unit tests.
 * Never includes password secrets.
 */
export function buildProfileUpdatePreview(
  currentUser: AuthenticatedUser,
  patch: { name?: string; avatarDataUrl?: string }
): AuthenticatedUser {
  validateProfilePatch(patch);
  const nextName = patch.name !== undefined ? patch.name.trim() : currentUser.name;
  const nextAvatarUrl = patch.avatarDataUrl !== undefined ? patch.avatarDataUrl : currentUser.avatarUrl;
  const preview: AuthenticatedUser = {
    id: currentUser.id,
    name: nextName,
    email: currentUser.email,
    role: currentUser.role,
  };
  if (currentUser.status !== undefined) preview.status = currentUser.status;
  if (nextAvatarUrl !== undefined) preview.avatarUrl = nextAvatarUrl;
  return preview;
}

/**
 * Updates the caller's own profile (display name and/or avatar).
 * Self-only: only the row matching callerUserId is ever updated; callers
 * must pass the session user id (route handlers never accept a target id).
 * Validation runs before any store access, so invalid patches are rejected
 * even when the database is unreachable.
 * Throws PROFILE_NAME_INVALID / PROFILE_AVATAR_INVALID on validation
 * failure, PROFILE_NOTHING_TO_UPDATE when the patch is empty,
 * PROFILE_NOT_FOUND when the user row is missing.
 */
export async function updateProfileAsync(
  callerUserId: string,
  patch: { name?: string; avatarDataUrl?: string }
): Promise<AuthenticatedUser> {
  validateProfilePatch(patch);
  if (!callerUserId || typeof callerUserId !== 'string' || !callerUserId.trim()) {
    throw new Error('PROFILE_NOT_AUTHENTICATED');
  }
  if (patch?.name === undefined && patch?.avatarDataUrl === undefined) {
    throw new Error('PROFILE_NOTHING_TO_UPDATE');
  }
  if (!hasAnyDatabaseConfigured()) {
    throw new Error('PROFILE_STORE_UNAVAILABLE');
  }

  const { result: row } = await executeDb('auth.profile_read', async (pool, role) => {
    await ensureAuthTablesOnRole(pool, role);
    try {
      const res = await pool.query(
        `SELECT id, name, email, role, status, avatar_url FROM users WHERE id = $1 LIMIT 1`,
        [callerUserId]
      );
      return res.rows[0] || null;
    } catch (err: any) {
      if (!/avatar_url/i.test(String(err?.message || ''))) throw err;
      const res = await pool.query(
        `SELECT id, name, email, role, status FROM users WHERE id = $1 LIMIT 1`,
        [callerUserId]
      );
      return res.rows[0] || null;
    }
  });
  if (!row) {
    throw new Error('PROFILE_NOT_FOUND');
  }

  const currentUser: AuthenticatedUser = {
    id: row.id,
    name: row.name,
    email: row.email,
    role: row.role || DEFAULT_ADMIN_ROLE,
    status: row.status,
    avatarUrl: row.avatar_url ?? undefined,
  };
  const preview = buildProfileUpdatePreview(currentUser, patch);

  const now = new Date().toISOString();
  const { role: writtenRole } = await executeDb('auth.profile_update', async (pool, role) => {
    await ensureAuthTablesOnRole(pool, role);
    if (patch.avatarDataUrl !== undefined) {
      await pool.query(
        `UPDATE users SET name = $1, avatar_url = $2, updated_at = $3 WHERE id = $4`,
        [preview.name, preview.avatarUrl || null, now, callerUserId]
      );
    } else {
      await pool.query(
        `UPDATE users SET name = $1, updated_at = $2 WHERE id = $3`,
        [preview.name, now, callerUserId]
      );
    }
  });
  await recordMutationAndSync(getDualDbManager(), writtenRole, {
    tableName: 'users',
    recordKey: callerUserId,
    operation: 'UPSERT',
    payload: {
      __opMode: 'profile_update',
      id: callerUserId,
      name: preview.name,
      has_avatar: patch.avatarDataUrl !== undefined,
      avatar_url: preview.avatarUrl || null,
      updated_at: now,
    },
    updatedAtTs: Date.parse(now) || Date.now(),
  });
  // Never log secrets or avatar payloads here.
  return preview;
}
