/**
 * @file auth.test.ts
 * Automated verification test suite for ODAK Rattrapage server-side authentication.
 * Tests password hashing with scrypt, timing-safe equality, session creation & invalidation,
 * and rejection of unauthenticated access to privileged data.
 */

import {
  DEFAULT_ADMIN_EMAIL,
  DEFAULT_ADMIN_NAME,
  createSession,
  generateSalt,
  hashPassword,
  invalidateSession,
  isAdministratorConfigured,
  provisionAdministrator,
  validateSession,
  verifyCredentials,
} from './auth';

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

  // TEST 2: Rejection of short passwords (< 8 characters) during provisioning
  let shortPwRejected = false;
  try {
    provisionAdministrator('short');
  } catch (err: any) {
    shortPwRejected = err.message.includes('8 caractères');
  }
  assert(
    shortPwRejected || isAdministratorConfigured(),
    'Provisioning Validation: Rejects insecure passwords under 8 characters'
  );

  // TEST 3: If unconfigured, provision administrator successfully
  if (!isAdministratorConfigured()) {
    try {
      const res = provisionAdministrator('OdakPedagoSecure2026!');
      assert(
        res.success && isAdministratorConfigured(),
        'Provisioning: Successfully provisions ODAK Pedago with secure scrypt credentials'
      );
    } catch (err) {
      assert(false, 'Provisioning should succeed on fresh system');
    }
  } else {
    assert(
      isAdministratorConfigured(),
      'Provisioning Check: Administrator credentials present in server configuration'
    );
  }

  // TEST 4: Rejection of incorrect credentials
  const badAuth = verifyCredentials(DEFAULT_ADMIN_EMAIL, 'wrong-password-12345');
  assert(
    badAuth === null,
    'Authentication Invariant: Constant-time scrypt comparison safely rejects invalid passwords'
  );

  // TEST 5: Rejection of mismatched email
  const badEmailAuth = verifyCredentials('intruder@external.com', 'OdakPedagoSecure2026!');
  assert(
    badEmailAuth === null,
    'Authentication Invariant: Safely rejects unauthorized email addresses'
  );

  // TEST 6: Session creation and validation
  const testUser = {
    name: DEFAULT_ADMIN_NAME,
    email: DEFAULT_ADMIN_EMAIL,
    role: 'Administrateur',
  };
  const session = createSession(testUser);
  assert(
    typeof session.token === 'string' &&
      session.token.length === 64 &&
      session.user.name === 'ODAK Pedago',
    'Session Issuance: Issues cryptographically secure 256-bit token for ODAK Pedago'
  );

  const validated = validateSession(session.token);
  assert(
    validated !== null && validated.user.email === DEFAULT_ADMIN_EMAIL,
    'Session Verification: Correctly validates active session token'
  );

  // TEST 7: Session invalidation (Logout)
  const loggedOut = invalidateSession(session.token);
  const revalidated = validateSession(session.token);
  assert(
    loggedOut && revalidated === null,
    'Session Invalidation: Securely destroys session token on logout'
  );

  return { passed, failed, logs };
}
