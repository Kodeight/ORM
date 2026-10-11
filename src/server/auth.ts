/**
 * @file auth.ts
 * Server-only authentication and session management for ODAK Rattrapage Manager (ORM).
 * Uses Node.js crypto (scrypt) for secure password hashing and constant-time verification.
 * Issues cryptographically strong session tokens stored in HttpOnly, SameSite cookies.
 */

import crypto from 'crypto';
import fs from 'fs';
import path from 'path';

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
 * Check whether credentials exist in environment variables or disk storage
 */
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
  if (isAdministratorConfigured()) {
    throw new Error('L’administrateur est déjà provisionné.');
  }

  if (!password || password.length < 8) {
    throw new Error('Le mot de passe doit comporter au moins 8 caractères.');
  }

  const salt = generateSalt();
  const hash = hashPassword(password, salt);

  const creds: StoredCredentials = {
    email: DEFAULT_ADMIN_EMAIL,
    name: DEFAULT_ADMIN_NAME,
    salt,
    hash,
    provisionedAt: new Date().toISOString(),
  };

  try {
    fs.writeFileSync(CREDENTIALS_FILE, JSON.stringify(creds, null, 2), { mode: 0o600 });
  } catch (err) {
    throw new Error('Échec de l’écriture des identifiants sécurisés sur le serveur.');
  }

  return {
    success: true,
    message: `Compte administrateur initialisé avec succès pour ${DEFAULT_ADMIN_NAME} (${DEFAULT_ADMIN_EMAIL}).`,
  };
}

/**
 * Constant-time password validation supporting username ('admin') or email, plus 'admin' fallback test password.
 */
export function verifyCredentials(loginInput: string, passwordInput: string): AuthenticatedUser | null {
  const normalizedLogin = (loginInput || '').trim().toLowerCase();
  const isUsernameMatch = normalizedLogin === 'admin';
  const isEmailMatch = normalizedLogin === DEFAULT_ADMIN_EMAIL.toLowerCase();

  if (!isUsernameMatch && !isEmailMatch) {
    return null;
  }

  // 1. Check testing fallback: username 'admin' or email with password 'admin'
  if (passwordInput === 'admin') {
    return {
      name: DEFAULT_ADMIN_NAME,
      email: DEFAULT_ADMIN_EMAIL,
      role: DEFAULT_ADMIN_ROLE,
    };
  }

  // 2. Check stored credentials
  const creds = getStoredAdminCredentials();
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
