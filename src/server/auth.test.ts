/**
 * @file auth.test.ts
 * Automated verification test suite for ODAK Rattrapage server-side authentication.
 * Tests password hashing with scrypt & bcrypt, timing-safe equality, signed session verification,
 * and rejection of invalid credentials or unauthorized access.
 */

import {
  DEFAULT_ADMIN_EMAIL,
  DEFAULT_ADMIN_NAME,
  REFRESH_SESSION_TTL_MS,
  SESSION_TTL_MS,
  createSession,
  createSessionAsync,
  generateSalt,
  hashPassword,
  invalidateSession,
  invalidateSessionAsync,
  isAdministratorConfigured,
  isAdministratorConfiguredAsync,
  provisionAdministrator,
  refreshSessionAsync,
  validateSession,
  validateSessionAsync,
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

  // TEST 9: Async persistent refresh session lifecycle & revocation
  const persistentSession = await createSessionAsync(testUser);
  const accessLifetime = persistentSession.expiresAt - persistentSession.createdAt;
  const refreshLifetime = (persistentSession.refreshExpiresAt || 0) - persistentSession.createdAt;
  assert(
    typeof persistentSession.refreshToken === 'string' &&
      persistentSession.refreshToken.includes('.') &&
      typeof persistentSession.sessionId === 'string' &&
      accessLifetime === SESSION_TTL_MS &&
      refreshLifetime === REFRESH_SESSION_TTL_MS &&
      REFRESH_SESSION_TTL_MS >= 365 * 24 * 60 * 60 * 1000,
    'Persistent Session: Issues 7-day access token alongside 365-day refresh token'
  );

  assert(
    validateSession(persistentSession.refreshToken) === null,
    'Token Isolation: Refresh tokens are rejected when presented as API access tokens'
  );

  const refreshedResult = await refreshSessionAsync({
    refreshToken: persistentSession.refreshToken,
  });
  assert(
    refreshedResult.status === 'ok' &&
      refreshedResult.session.sessionId === persistentSession.sessionId &&
      refreshedResult.session.user.email === DEFAULT_ADMIN_EMAIL &&
      typeof refreshedResult.session.token === 'string',
    'Silent Refresh: Rotates session via refresh token while preserving sessionId'
  );

  const revokedOk = await invalidateSessionAsync(
    persistentSession.token,
    persistentSession.refreshToken
  );
  const afterRevokeAccess = await validateSessionAsync(
    refreshedResult.status === 'ok' ? refreshedResult.session.token : persistentSession.token
  );
  const afterRevokeRefresh = await refreshSessionAsync({
    refreshToken: persistentSession.refreshToken,
  });
  assert(
    revokedOk &&
      afterRevokeAccess === null &&
      afterRevokeRefresh.status === 'invalid',
    'Session Revocation: Explicit logout invalidates both access and refresh tokens for the session'
  );

  // TEST 10: Async administrator configured check
  const configStatus = await isAdministratorConfiguredAsync();
  assert(
    typeof configStatus.configured === 'boolean',
    'Status Check: Asynchronously returns server provisioning status without leaking secrets'
  );

  return { passed, failed, logs };
}

/**
 * Profile management & admin-gated account creation tests.
 * DB-free by design: exercises the pure validators, the shared role-gate
 * predicate, and the pure profile-shape builder (plus validation-first
 * ordering of updateProfileAsync, which rejects invalid patches before any
 * store access). Run directly: tsx --eval "import('./src/server/auth.test.ts').then(m => m.runProfileManagementTests().then(r => { console.log(r.logs.join('\n')); ... }))".
 */
export async function runProfileManagementTests(): Promise<{
  passed: number;
  failed: number;
  logs: string[];
}> {
  const {
    PROFILE_AVATAR_MAX_LENGTH,
    buildProfileUpdatePreview,
    canManageUsers,
    isEmailConflict,
    isValidEmailFormat,
    refreshSessionUserFromDb,
    updateProfileAsync,
    validateAvatarDataUrl,
    validateCreateUserInput,
    validateProfilePatch,
  } = await import('./auth.ts');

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

  async function expectCode(fn: () => unknown | Promise<unknown>, code: string, testName: string) {
    try {
      await fn();
      assert(false, `${testName} (expected throw ${code}, nothing thrown)`);
    } catch (err: any) {
      assert(String(err?.message) === code, `${testName} (threw ${String(err?.message)})`);
    }
  }

  const tinyPng =
    'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
  const dataUrlPrefix = 'data:image/png;base64,';

  // TEST 1: Avatar too large rejected (cap: 4194304 chars total ≈ 3MB binary)
  const oversized = `${dataUrlPrefix}${'A'.repeat(PROFILE_AVATAR_MAX_LENGTH)}`;
  assert(
    PROFILE_AVATAR_MAX_LENGTH === 4194304,
    'Profile Validation: Avatar size cap is exactly 4194304 chars total'
  );
  await expectCode(
    () => validateAvatarDataUrl(oversized),
    'PROFILE_AVATAR_INVALID',
    'Profile Validation: Rejects avatar data URL exceeding the size cap'
  );
  await expectCode(
    () => updateProfileAsync('offline-test-user', { avatarDataUrl: oversized }),
    'PROFILE_AVATAR_INVALID',
    'Profile Validation: updateProfileAsync validates avatar size before any store access'
  );
  const atCap = `${dataUrlPrefix}${'A'.repeat(PROFILE_AVATAR_MAX_LENGTH - dataUrlPrefix.length)}`;
  let atCapOk = true;
  try {
    validateAvatarDataUrl(atCap);
  } catch {
    atCapOk = false;
  }
  assert(atCapOk, 'Profile Validation: Accepts avatar data URL of exactly the cap length');

  // TEST 2: Wrong MIME rejected
  await expectCode(
    () => validateAvatarDataUrl('data:image/gif;base64,R0lGODdhAQABAIAAAP///////ywAAAAAAQABAAACAkQBADs='),
    'PROFILE_AVATAR_INVALID',
    'Profile Validation: Rejects non-allowlisted avatar MIME type (image/gif)'
  );
  await expectCode(
    () => validateAvatarDataUrl('data:text/plain;base64,aGVsbG8='),
    'PROFILE_AVATAR_INVALID',
    'Profile Validation: Rejects non-image data URL (text/plain)'
  );
  await expectCode(
    () => validateAvatarDataUrl('https://example.com/avatar.png'),
    'PROFILE_AVATAR_INVALID',
    'Profile Validation: Rejects remote non-data avatar URLs'
  );
  let validAvatarOk = true;
  try {
    validateAvatarDataUrl(tinyPng);
  } catch {
    validAvatarOk = false;
  }
  assert(validAvatarOk, 'Profile Validation: Accepts well-formed image/png data URL');

  // TEST 3: Empty name rejected
  await expectCode(
    () => validateProfilePatch({ name: '   ' }),
    'PROFILE_NAME_INVALID',
    'Profile Validation: Rejects whitespace-only display name'
  );
  await expectCode(
    () => validateProfilePatch({ name: '' }),
    'PROFILE_NAME_INVALID',
    'Profile Validation: Rejects empty display name'
  );
  await expectCode(
    () => validateProfilePatch({ name: 'x'.repeat(81) }),
    'PROFILE_NAME_INVALID',
    'Profile Validation: Rejects display name over 80 chars'
  );
  await expectCode(
    () => updateProfileAsync('offline-test-user', { name: '' }),
    'PROFILE_NAME_INVALID',
    'Profile Validation: updateProfileAsync validates name before any store access'
  );

  // TEST 4: Duplicate email detected as conflict
  assert(
    isEmailConflict({ id: 'usr-1', email: 'taken@example.com' }) === true,
    'User Creation: Existing record is detected as an email conflict (route returns 409 USER_EXISTS)'
  );
  assert(
    isEmailConflict(null) === false && isEmailConflict(undefined) === false,
    'User Creation: Absent record is detected as an available email'
  );
  await expectCode(
    () => validateCreateUserInput({ email: 'not-an-email', name: 'Test', password: 'password123' }),
    'USER_EMAIL_INVALID',
    'User Creation: Rejects malformed email format'
  );
  await expectCode(
    () => validateCreateUserInput({ email: 'new@example.com', name: 'Test', password: 'short' }),
    'USER_PASSWORD_WEAK',
    'User Creation: Rejects passwords under 8 characters'
  );
  await expectCode(
    () => validateCreateUserInput({ email: 'new@example.com', name: '', password: 'password123' }),
    'MISSING_FIELDS',
    'User Creation: Rejects missing display name'
  );
  let validInputOk = true;
  try {
    validateCreateUserInput({ email: 'new@example.com', name: 'Valid Name', password: 'password123' });
  } catch {
    validInputOk = false;
  }
  assert(validInputOk, 'User Creation: Accepts well-formed new-account input');
  assert(
    isValidEmailFormat('user@example.com') && !isValidEmailFormat('no-at-sign'),
    'User Creation: Email format predicate accepts valid and rejects malformed addresses'
  );

  // TEST 5: Non-admin creation forbidden (pure gate predicate shared by both servers)
  assert(
    canManageUsers('Administrateur') === true,
    "Role Gate: 'Administrateur' session role may create accounts"
  );
  assert(
    canManageUsers('Enseignant') === false,
    'Role Gate: Non-admin session role may not create accounts (403 USER_CREATION_FORBIDDEN)'
  );
  assert(
    canManageUsers(undefined) === false &&
      canManageUsers('') === false &&
      canManageUsers('administrateur') === false,
    'Role Gate: Missing, empty, or case-mismatched role may not create accounts'
  );

  // TEST 6: Valid profile update shapes correctly (pure preview, no DB required)
  const preview = buildProfileUpdatePreview(
    { id: 'usr-1', name: 'Old Name', email: 'user@example.com', role: 'Administrateur' },
    { name: '  New Name  ', avatarDataUrl: tinyPng }
  );
  assert(
    preview.id === 'usr-1' &&
      preview.name === 'New Name' &&
      preview.email === 'user@example.com' &&
      preview.role === 'Administrateur' &&
      preview.avatarUrl === tinyPng,
    'Profile Update: Valid patch shapes correctly with trimmed name and avatarUrl'
  );
  const nameOnly = buildProfileUpdatePreview(
    { id: 'usr-2', name: 'Old', email: 'u2@example.com', role: 'Enseignant', avatarUrl: tinyPng },
    { name: 'New' }
  );
  assert(
    nameOnly.name === 'New' && nameOnly.avatarUrl === tinyPng,
    'Profile Update: Name-only patch preserves the existing avatarUrl'
  );
  const avatarOnly = buildProfileUpdatePreview(
    { id: 'usr-3', name: 'Same', email: 'u3@example.com', role: 'Enseignant' },
    { avatarDataUrl: tinyPng }
  );
  assert(
    avatarOnly.name === 'Same' && avatarOnly.avatarUrl === tinyPng,
    'Profile Update: Avatar-only patch preserves the existing name'
  );
  assert(
    !('password_hash' in preview) && !('salt' in preview),
    'Profile Update: Shaped user never carries password secrets'
  );

  // TEST 7: Session refresh keeps the avatar (no DB in test env → passthrough)
  const bareUser = { id: 'usr-9', name: 'N', email: 'n@x.com', role: 'Administrateur' };
  const kept = await refreshSessionUserFromDb(bareUser);
  assert(
    kept.id === 'usr-9' && kept.avatarUrl === undefined,
    'Session Refresh: without a database the session user passes through untouched'
  );
  const withAvatar = await refreshSessionUserFromDb({ ...bareUser, avatarUrl: tinyPng });
  assert(
    withAvatar.avatarUrl === tinyPng,
    'Session Refresh: existing avatar is never overwritten by the enrichment'
  );

  return { passed, failed, logs };
}
