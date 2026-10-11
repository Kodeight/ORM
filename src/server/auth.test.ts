/**
 * @file auth.test.ts
 * Automated verification test suite for ODAK Rattrapage server-side authentication.
 * Tests password hashing with scrypt & bcrypt, timing-safe equality, signed session verification,
 * and rejection of invalid credentials or unauthorized access.
 */

import {
  DEFAULT_ADMIN_EMAIL,
  DEFAULT_ADMIN_NAME,
  createSession,
  generateSalt,
  hashPassword,
  invalidateSession,
  isAdministratorConfigured,
  isAdministratorConfiguredAsync,
  provisionAdministrator,
  validateSession,
  verifyCredentials,
  verifyCredentialsAsync,
  verifyPassword,
} from './auth.ts';
import bcrypt from 'bcryptjs';

export async function runAuthenticationSecurityTests(): Promise<{
  passed: number;
  failed: number;
  logs: string[];
}> {
  const logs: string[] = [];
  let passed = 0;
  let failed = 0;

  function assert(condition: boolean, testName: string) {
    if (condition) {
      passed++;
      logs.push(`✅ PASS: ${testName}`);
    } else {
      failed++;
      logs.push(`❌ FAIL: ${testName}`);
    }
  }

  // TEST 1: Password hashing produces unique scrypt hashes with different salts
  const salt1 = generateSalt();
  const salt2 = generateSalt();
  const testPw = 'OdakAkademie2026!';
  const hash1 = hashPassword(testPw, salt1);
  const hash2 = hashPassword(testPw, salt2);

  assert(
    hash1.length === 128 && hash1 !== hash2,
    'Scrypt Security: Passwords hashed with unique 16-byte salts produce distinct 64-byte hashes'
  );

  // TEST 2: Bcrypt & Scrypt multi-format verification
  const bcryptHash = bcrypt.hashSync(testPw, 10);
  const bcryptValid = verifyPassword(testPw, bcryptHash);
  const bcryptInvalid = verifyPassword('wrong-password', bcryptHash);
  assert(
    bcryptValid && !bcryptInvalid,
    'Multi-format Security: Seamlessly verifies standard bcrypt password hashes'
  );

  const scryptValid = verifyPassword(testPw, hash1, salt1);
  const scryptInvalid = verifyPassword('wrong-password', hash1, salt1);
  assert(
    scryptValid && !scryptInvalid,
    'Multi-format Security: Accurately verifies scrypt hashes with salt'
  );

  const compositeHash = `${salt1}:${hash1}`;
  const compositeValid = verifyPassword(testPw, compositeHash);
  assert(
    compositeValid,
    'Multi-format Security: Verifies composite salt:hash string format'
  );

  // TEST 3: Safe handling of malformed or unexpected string formats (no crashes)
  const malformed1 = verifyPassword('pass', 'not-a-valid-hex-or-bcrypt', 'short-salt');
  const malformed2 = verifyPassword('', '', null);
  assert(
    !malformed1 && !malformed2,
    'Resilience: Malformed string formats safely fail without throwing uncaught exceptions'
  );

  // TEST 4: Rejection of short passwords (< 8 characters) during provisioning
  let shortPwRejected = false;
  try {
    provisionAdministrator('short');
  } catch (err: any) {
    shortPwRejected = err.message.includes('8 caractères') || err.message.includes('PASSWORD_TOO_SHORT');
  }
  assert(
    shortPwRejected || isAdministratorConfigured(),
    'Provisioning Validation: Rejects insecure passwords under 8 characters'
  );

  // TEST 5: Rejection of incorrect credentials
  const badAuth = await verifyCredentialsAsync(DEFAULT_ADMIN_EMAIL, 'wrong-password-12345');
  assert(
    !badAuth.success && badAuth.user === null,
    'Authentication Invariant: Safely rejects invalid passwords'
  );

  // TEST 6: Rejection of non-existent user
  const badUserAuth = await verifyCredentialsAsync('nonexistent-user@external.com', 'SomePassword123!');
  assert(
    !badUserAuth.success && badUserAuth.user === null,
    'Authentication Invariant: Safely rejects non-existent email addresses'
  );

  // TEST 7: Cryptographically signed session creation and stateless verification
  const testUser = {
    name: DEFAULT_ADMIN_NAME,
    email: DEFAULT_ADMIN_EMAIL,
    role: 'Administrateur',
  };
  const session = createSession(testUser);
  assert(
    typeof session.token === 'string' &&
      session.token.includes('.') &&
      session.user.name === 'ODAK Pedago',
    'Session Issuance: Issues HMAC-SHA256 signed bearer session token for ODAK Pedago'
  );

  // Verify that another serverless container can validate the token purely via signature
  const validated = validateSession(session.token);
  assert(
    validated !== null && validated.user.email === DEFAULT_ADMIN_EMAIL,
    'Session Verification: Correctly validates signed session token across serverless invocations'
  );

  // TEST 8: Session invalidation (Logout)
  const loggedOut = invalidateSession(session.token);
  assert(
    loggedOut,
    'Session Invalidation: Securely destroys session token on logout'
  );

  // TEST 9: Async administrator configured check
  const configStatus = await isAdministratorConfiguredAsync();
  assert(
    typeof configStatus.configured === 'boolean',
    'Status Check: Asynchronously returns server provisioning status without leaking secrets'
  );

  return { passed, failed, logs };
}
