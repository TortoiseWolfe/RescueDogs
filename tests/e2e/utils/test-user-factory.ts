/**
 * Test User Factory - Dynamic user creation for E2E tests
 * Feature: 027-signup-e2e-tests
 *
 * Uses Supabase admin API to:
 * - Create users dynamically in tests
 * - Auto-confirm email addresses
 * - Clean up users after tests
 *
 * This enables self-contained E2E tests that don't rely on pre-seeded users.
 */

import { createClient, SupabaseClient, User } from '@supabase/supabase-js';
import { expect, type Page, type Browser } from '@playwright/test';
import { KeyDerivationService } from '@/lib/messaging/key-derivation';
import { findAuthUserByEmail } from './find-auth-user';
import {
  obtainAuthSession,
  isSupabaseCaptchaEnforced,
} from '../../fixtures/captcha-auth';
import { waitForCaptchaIfPresent } from './captcha-ui';
import { TEST_PASSWORD } from '../../helpers/test-password';

/**
 * Email domain for test users.
 *
 * IMPORTANT: Supabase validates email domains for MX (mail exchange) records.
 * - `@example.com` is BLOCKED (reserved domain)
 * - Custom domains without email infrastructure are BLOCKED
 * - Gmail with plus aliases WORKS: `person34@example.com`
 *
 * Priority order:
 * 1. TEST_EMAIL_DOMAIN (explicit setting)
 * 2. Domain derived from TEST_USER_PRIMARY_EMAIL (recommended)
 * 3. 'example.com' (fallback - will fail with Supabase)
 *
 * @example
 * // .env - Option 1: Use explicit domain
 * TEST_EMAIL_DOMAIN=person07@example.com
 *
 * // .env - Option 2: Derive from primary test user (recommended)
 * TEST_USER_PRIMARY_EMAIL=person09@example.com
 */
function getDerivedEmailDomain(): string {
  // First check if TEST_EMAIL_DOMAIN is explicitly set
  if (process.env.TEST_EMAIL_DOMAIN) {
    return process.env.TEST_EMAIL_DOMAIN;
  }

  // Try to derive from TEST_USER_PRIMARY_EMAIL
  const primaryEmail = process.env.TEST_USER_PRIMARY_EMAIL || '';
  if (primaryEmail.includes('@gmail.com')) {
    // Extract base user from Gmail (e.g., "person26@example.com" -> "user")
    const baseUser = primaryEmail.split('+')[0] || primaryEmail.split('@')[0];
    return `${baseUser}+e2e@gmail.com`;
  }

  if (primaryEmail.includes('@')) {
    // Use the same domain as primary email
    return primaryEmail.split('@')[1];
  }

  // Fallback - will fail with Supabase
  return 'example.com';
}

export const TEST_EMAIL_DOMAIN = getDerivedEmailDomain();

// Warn if using fallback domain (will fail with Supabase)
if (TEST_EMAIL_DOMAIN === 'example.com') {
  console.warn(
    '\n⚠️  WARNING: No valid email domain configured!\n' +
      '   E2E tests will fail because Supabase rejects @example.com emails.\n' +
      '   Set TEST_USER_PRIMARY_EMAIL or TEST_EMAIL_DOMAIN in .env\n' +
      '   (e.g., TEST_USER_PRIMARY_EMAIL=person38@example.com)\n'
  );
}

export interface TestUser {
  id: string;
  email: string;
  password: string;
}

let adminClient: SupabaseClient | null = null;

/**
 * Get or create the Supabase admin client
 * Uses SUPABASE_SERVICE_ROLE_KEY for admin operations
 */
export function getAdminClient(): SupabaseClient | null {
  if (adminClient) return adminClient;

  // In-container admin client: prefer SUPABASE_ADMIN_URL (the compose-internal
  // Kong hostname, e.g. supabase-kong:8000) when running against the local
  // sandbox, since Node-in-container can't reach the host-published localhost
  // port. Falls back to NEXT_PUBLIC_SUPABASE_URL — which is what cloud/CI use
  // (SUPABASE_ADMIN_URL is unset there), so those paths are unchanged. See #121.
  const supabaseUrl =
    process.env.SUPABASE_ADMIN_URL || process.env.NEXT_PUBLIC_SUPABASE_URL;
  const supabaseServiceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;

  if (!supabaseUrl || !supabaseServiceKey) {
    console.warn(
      'Test User Factory: SUPABASE_SERVICE_ROLE_KEY not configured. ' +
        'Dynamic user creation will not work.'
    );
    return null;
  }

  adminClient = createClient(supabaseUrl, supabaseServiceKey, {
    auth: {
      autoRefreshToken: false,
      persistSession: false,
    },
  });

  return adminClient;
}

/**
 * The admin client, or a thrown Error naming what could not be seeded.
 *
 * Seed helpers used to return null when this was missing and every spec then wrote
 * `test.skip(!fixture, ...)`, so a run with no service-role key reported the whole
 * suite as skipped-and-green (#1378). A seed that cannot run is a failed test.
 */
export function requireAdminClient(seeding: string): SupabaseClient {
  const client = getAdminClient();
  if (!client) {
    throw new Error(
      `${seeding}: admin client unavailable — SUPABASE_SERVICE_ROLE_KEY and ` +
        `SUPABASE_ADMIN_URL/NEXT_PUBLIC_SUPABASE_URL must be set`
    );
  }
  return client;
}

/**
 * Create a test user with auto-confirmed email
 *
 * @param email - User email address
 * @param password - User password (must meet Supabase requirements)
 * @param options - Optional: username for user_profiles, additional metadata
 * @returns TestUser object with id, email, password
 *
 * @example
 * const user = await createTestUser('test@example.com', 'Password123!');
 * // user is now created and email-confirmed
 * await deleteTestUser(user.id);
 */
export async function createTestUser(
  email: string,
  password: string,
  options?: {
    username?: string;
    createProfile?: boolean;
    metadata?: Record<string, unknown>;
  }
): Promise<TestUser | null> {
  const client = getAdminClient();
  if (!client) {
    console.error('createTestUser: Admin client not available');
    return null;
  }

  // Create user with email confirmed.
  // app_metadata.e2e stops the #316 rescue-welcome trigger/Edge Function from
  // calling Resend on the shared Cloud project (E2E would burn the free quota).
  const create = () =>
    client.auth.admin.createUser({
      email,
      password,
      email_confirm: true, // Auto-confirm email
      user_metadata: options?.metadata,
      app_metadata: { e2e: true },
    });

  // Create first. Looking the email up beforehand pages through every account
  // in the project (up to 20 pages of 1000), and almost every email here is new,
  // so the lookup only runs when the create says the email is taken.
  let { data, error } = await create();

  if (
    error &&
    /already (been )?registered|already exists/i.test(error.message)
  ) {
    const existingUser = await findAuthUserByEmail(client, email);
    if (existingUser) {
      console.log(
        `createTestUser: User ${email} already exists, deleting first`
      );
      await deleteTestUser(existingUser.id);
      ({ data, error } = await create());
    }
  }

  if (error) {
    console.error(
      `createTestUser: Failed to create user ${email}:`,
      error.message
    );
    return null;
  }

  if (!data.user) {
    console.error(`createTestUser: No user returned for ${email}`);
    return null;
  }

  console.log(`createTestUser: Created user ${email} with id ${data.user.id}`);

  // Create user_profiles record if requested
  if (options?.createProfile !== false) {
    const username = options?.username || email.split('@')[0];
    await createUserProfile(data.user.id, username);
  }

  return {
    id: data.user.id,
    email,
    password,
  };
}

/**
 * Create a user_profiles record for a user
 *
 * Required for messaging/connection features to work properly.
 */
export async function createUserProfile(
  userId: string,
  username: string
): Promise<boolean> {
  const client = getAdminClient();
  if (!client) return false;

  // Check if profile already exists
  const { data: existing } = await client
    .from('user_profiles')
    .select('id')
    .eq('id', userId)
    .single();

  if (existing) {
    console.log(`createUserProfile: Profile already exists for ${userId}`);
    return true;
  }

  const { error } = await client.from('user_profiles').insert({
    id: userId,
    username,
    display_name: username,
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
  });

  if (error) {
    console.error(`createUserProfile: Failed for ${userId}:`, error.message);
    return false;
  }

  console.log(
    `createUserProfile: Created profile for ${userId} with username ${username}`
  );
  return true;
}

/**
 * Delete a test user and their associated data
 *
 * Cleans up in order:
 * 1. Messages sent by user
 * 2. Conversations involving user
 * 3. User connections
 * 4. User profile
 * 5. Auth user
 */
export async function deleteTestUser(userId: string): Promise<boolean> {
  const client = getAdminClient();
  if (!client) return false;

  try {
    // Clean up messaging data
    await client.from('messages').delete().eq('sender_id', userId);

    await client
      .from('conversations')
      .delete()
      .or(`participant_1_id.eq.${userId},participant_2_id.eq.${userId}`);

    await client
      .from('user_connections')
      .delete()
      .or(`requester_id.eq.${userId},addressee_id.eq.${userId}`);

    // Clean up user profile
    await client.from('user_profiles').delete().eq('id', userId);

    // Delete auth user
    const { error } = await client.auth.admin.deleteUser(userId);

    if (error) {
      console.error(
        `deleteTestUser: Failed to delete auth user ${userId}:`,
        error.message
      );
      return false;
    }

    console.log(`deleteTestUser: Successfully deleted user ${userId}`);
    return true;
  } catch (err) {
    console.error(`deleteTestUser: Error deleting user ${userId}:`, err);
    return false;
  }
}

/**
 * Delete a test user by email address
 */
export async function deleteTestUserByEmail(email: string): Promise<boolean> {
  const client = getAdminClient();
  if (!client) return false;

  const user = await findAuthUserByEmail(client, email);

  if (!user) {
    console.log(`deleteTestUserByEmail: User ${email} not found`);
    return true; // Already doesn't exist
  }

  return deleteTestUser(user.id);
}

/**
 * Get user by email address
 */
export async function getUserByEmail(email: string): Promise<User | null> {
  const client = getAdminClient();
  if (!client) return null;

  return findAuthUserByEmail(client, email);
}

/**
 * Check if admin client is available
 */
export function isAdminClientAvailable(): boolean {
  return getAdminClient() !== null;
}

/**
 * Ensure a test user has valid encryption keys in the database.
 *
 * Uses the admin API to directly insert password-derived keys,
 * bypassing the browser-based setup flow (ReAuthModal, /messages/setup)
 * which is unreliable on Supabase free tier due to timeouts.
 *
 * This follows the same pattern as scripts/initialize-test-keys.ts.
 *
 * @param email - User email address
 * @param password - Password to derive encryption keys from
 * @returns true if keys exist (or were created), false on failure
 */
export async function ensureEncryptionKeys(
  email: string,
  password: string
): Promise<boolean> {
  const admin = getAdminClient();
  if (!admin) {
    console.error(`ensureEncryptionKeys: Admin client not available`);
    return false;
  }

  const user = await getUserByEmail(email);
  if (!user) {
    console.error(`ensureEncryptionKeys: User ${email} not found`);
    return false;
  }

  // Check if keys already exist — if so, keep them. Deleting and recreating
  // with a new random salt every CI run was the root cause of all ECDH
  // decryption failures: the auth-setup job would create keys with salt S1,
  // then shards would race to derive from S1, and any transient error meant
  // a shard got wrong keys. Persistent keys eliminate this entirely.
  const { data: existing } = await admin
    .from('user_encryption_keys')
    .select('id')
    .eq('user_id', user.id)
    .eq('revoked', false)
    .maybeSingle();

  if (existing) {
    console.log(`✓ Encryption keys already exist for ${email} — keeping`);
    return true;
  }

  // Only create if no keys exist (first-ever run for this user)
  const kds = new KeyDerivationService();
  const salt = kds.generateSalt();
  const keyPair = await kds.deriveKeyPair({ password, salt });

  const { error } = await admin.from('user_encryption_keys').insert({
    user_id: user.id,
    public_key: keyPair.publicKeyJwk,
    encryption_salt: keyPair.salt,
    device_id: null,
    expires_at: null,
    revoked: false,
  });

  if (error) {
    console.error(`ensureEncryptionKeys: Failed for ${email}:`, error.message);
    return false;
  }

  console.log(`✓ Encryption keys created for ${email} via admin API`);
  return true;
}

/**
 * Generate a unique test email using TEST_EMAIL_DOMAIN
 *
 * Supports Gmail plus aliases (e.g., person09@example.com)
 * When using Gmail, the prefix is added as a plus-alias tag.
 *
 * @param prefix - Prefix for the email (default: 'e2e-test')
 * @returns Unique email address
 *
 * @example
 * // With TEST_EMAIL_DOMAIN=example.com (default)
 * generateTestEmail('signup') // => 'signup-1234567890-abc123@example.com'
 *
 * // With TEST_EMAIL_DOMAIN=person07@example.com
 * generateTestEmail('signup') // => 'person08@example.com'
 */
export function generateTestEmail(prefix = 'e2e-test'): string {
  const domain = TEST_EMAIL_DOMAIN;
  const uniqueSuffix = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

  // Handle Gmail plus alias format (e.g., person07@example.com)
  if (domain.includes('@gmail.com')) {
    const [baseUser] = domain.split('@');
    // Append prefix to the existing plus alias or create new one
    if (baseUser.includes('+')) {
      const [user, existingTag] = baseUser.split('+');
      return `${user}+${existingTag}-${prefix}-${uniqueSuffix}@gmail.com`;
    }
    return `${baseUser}+${prefix}-${uniqueSuffix}@gmail.com`;
  }

  // Standard domain format
  return `${prefix}-${uniqueSuffix}@${domain}`;
}

/**
 * Default test password that meets Supabase requirements
 */
export const DEFAULT_TEST_PASSWORD = TEST_PASSWORD;

/**
 * Dismiss the cookie consent banner ("Accept All" button) if visible.
 *
 * Call this after page.goto() and before interacting with forms.
 * The banner overlays the page and can intercept button clicks.
 *
 * @param page - Playwright page object
 * @param options - Configuration options
 * @param options.timeout - Max time to wait for banner (default: 2000ms)
 *
 * @example
 * await page.goto('/sign-up');
 * await dismissCookieBanner(page);
 * // Now safe to interact with the sign-up form
 */
/**
 * Wait until a React controlled input on the page is actually hydrated —
 * i.e. its onChange handler is attached so typing updates React state.
 *
 * Why this exists: the CI E2E suite serves the STATIC export (`serve out`).
 * The sign-up form's HTML is server-rendered and immediately visible/clickable,
 * but its React `onSubmit`/`onChange` handlers only attach after hydration. On
 * slow CI runners the tests would fill fields and click "Sign Up" BEFORE
 * hydration, so nothing happened: no redirect, no error, no validation message —
 * exactly the `waitForURL` timeouts and `expect(hasError || redirected)` ==
 * false failures seen in CI. `waitForLoadState('domcontentloaded')` does NOT
 * cover this — the DOM is parsed long before React hydrates.
 *
 * Detection: type a sentinel into the target input, then poll until React has
 * re-rendered it back to that exact value. An un-hydrated (uncontrolled) input
 * would keep whatever the browser typed, but a hydrated *controlled* input only
 * shows the value once React's onChange → setState → re-render round-trips. We
 * clear the sentinel afterward so the real fill starts clean.
 *
 * @param page - Playwright page, already navigated to the form
 * @param options.selector - a controlled input to probe (default: the Email field)
 * @param options.timeout - max wait for hydration (default: 15000ms)
 *
 * @example
 * await page.goto('/sign-up');
 * await waitForHydration(page);
 * await dismissCookieBanner(page);
 * // Now the form's handlers are attached — safe to fill and submit
 */
export async function waitForHydration(
  page: Page,
  options: { selector?: string; timeout?: number } = {}
): Promise<void> {
  const { selector = 'input#email', timeout = 15000 } = options;

  // The React root must exist before any input can be controlled.
  await page.waitForLoadState('domcontentloaded');

  const input = page.locator(selector).first();
  await input.waitFor({ state: 'visible', timeout });

  const SENTINEL = '__hydration_probe__';

  await page.waitForFunction(
    ({ sel, sentinel }) => {
      const el = document.querySelector<HTMLInputElement>(sel);
      if (!el) return false;
      // Use the native setter so the keystroke path React listens to fires,
      // then dispatch input so a hydrated onChange runs. If hydrated, React
      // will have set el.value back to the sentinel on its next render tick.
      if (el.value !== sentinel) {
        const setter = Object.getOwnPropertyDescriptor(
          window.HTMLInputElement.prototype,
          'value'
        )?.set;
        setter?.call(el, sentinel);
        el.dispatchEvent(new Event('input', { bubbles: true }));
        return false; // give React a tick to round-trip; re-check next poll
      }
      return el.value === sentinel;
    },
    { sel: selector, sentinel: SENTINEL },
    { timeout, polling: 100 }
  );

  // Clear the sentinel so the real fill starts from an empty field.
  await input.fill('');
}

export async function dismissCookieBanner(
  page: Page,
  options: { timeout?: number } = {}
): Promise<void> {
  const { timeout = 2000 } = options;

  // Wait for page to stabilize first
  await page.waitForLoadState('domcontentloaded');
  await page.waitForTimeout(500);

  // Dismiss cookie consent banner using force click
  try {
    const acceptButton = page
      .getByRole('button', { name: /accept all/i })
      .first();
    if (await acceptButton.isVisible({ timeout }).catch(() => false)) {
      await acceptButton.click({ force: true });

      // CRITICAL: Wait for consent to persist to localStorage
      // React's useEffect saves consent asynchronously after state update.
      // Without this wait, navigating away before save completes loses consent.
      await page.waitForFunction(
        () => {
          try {
            const consent = localStorage.getItem('cookie-consent');
            if (!consent) return false;
            const parsed = JSON.parse(consent);
            return parsed.functional === true;
          } catch {
            return false;
          }
        },
        { timeout: 3000 }
      );
    }
  } catch {
    // Banner not present or already dismissed - continue silently
  }
}

/**
 * Wait for messaging to become ready after normal login (#60).
 *
 * Historically this filled ReAuthModal / /messages/setup with a second
 * messaging password. Device keys now bootstrap silently in
 * EncryptionKeyGate — this helper waits for that gate and only signs in
 * again if the auth session is missing.
 *
 * @param page - Playwright page object
 * @param password - Account password for fresh sign-in fallback only
 * @returns true if messaging is ready without a messaging-password UI
 *
 * @example
 * await page.goto('/messages');
 * await handleReAuthModal(page);
 * // Now messaging UI is accessible
 */
export async function handleReAuthModal(
  page: Page,
  password?: string
): Promise<boolean> {
  const testPassword =
    password || process.env.TEST_USER_PRIMARY_PASSWORD || TEST_PASSWORD;

  // Check if the CURRENT user's private key is in IndexedDB. After the
  // batch 7c migration, keys live in MessagingDB.messaging_private_keys
  // as non-extractable CryptoKey objects (no longer in localStorage).
  // We still derive userId from the Supabase auth-token in localStorage.
  const currentUserKeyExists = await page.evaluate(async () => {
    const sessionKey = Object.keys(localStorage).find(
      (k) => k.startsWith('sb-') && k.endsWith('-auth-token')
    );
    if (!sessionKey) return false;
    let userId: string | undefined;
    try {
      const session = JSON.parse(localStorage.getItem(sessionKey) || '{}');
      userId = session?.user?.id;
    } catch {
      return false;
    }
    if (!userId) return false;

    // Query IndexedDB for the user's private key.
    return new Promise<boolean>((resolve) => {
      try {
        const open = indexedDB.open('MessagingDB');
        open.onsuccess = () => {
          const db = open.result;
          if (!db.objectStoreNames.contains('messaging_private_keys')) {
            db.close();
            resolve(false);
            return;
          }
          const tx = db.transaction('messaging_private_keys', 'readonly');
          const req = tx.objectStore('messaging_private_keys').get(userId!);
          req.onsuccess = () => {
            db.close();
            resolve(req.result != null);
          };
          req.onerror = () => {
            db.close();
            resolve(false);
          };
        };
        open.onerror = () => resolve(false);
        // If MessagingDB doesn't exist yet, onupgradeneeded fires — bail.
        open.onupgradeneeded = (ev) => {
          (ev.target as IDBOpenDBRequest).transaction?.abort();
          resolve(false);
        };
      } catch {
        resolve(false);
      }
    });
  });
  if (currentUserKeyExists) {
    // Keys are in localStorage, but verify the auth session is actually valid.
    // Supabase's single-use refresh tokens can be consumed by a previous test
    // context, leaving localStorage keys intact but the session expired.
    // Check if the page shows authenticated state (no "Sign In" link in nav).
    await page.waitForTimeout(1000);
    const isAuthenticated = await page.evaluate(() => {
      // Check if the Supabase session has a non-expired access token
      const sessionKey = Object.keys(localStorage).find(
        (k) => k.startsWith('sb-') && k.endsWith('-auth-token')
      );
      if (!sessionKey) return false;
      try {
        const stored = JSON.parse(localStorage.getItem(sessionKey) || '{}');
        const expiresAt = stored?.expires_at;
        if (!expiresAt) return false;
        // Token must have at least 60 seconds remaining
        return expiresAt > Math.floor(Date.now() / 1000) + 60;
      } catch {
        return false;
      }
    });
    if (isAuthenticated) {
      // Token is valid in localStorage, but the Supabase JS client may not
      // have initialized the session yet (async useEffect in AuthContext).
      // Wait for the browser's Supabase client to report a valid session.
      await page.waitForFunction(
        () => {
          // Check if window.__supabase or the global Supabase client has a session.
          // The Supabase client stores the parsed session in memory after init.
          const sessionKey = Object.keys(localStorage).find(
            (k) => k.startsWith('sb-') && k.endsWith('-auth-token')
          );
          if (!sessionKey) return false;
          try {
            const stored = JSON.parse(localStorage.getItem(sessionKey) || '{}');
            // The session object must have access_token AND user — this means
            // the client has parsed it successfully.
            return !!(stored?.access_token && stored?.user?.id);
          } catch {
            return false;
          }
        },
        { timeout: 10000 }
      );
      // Give React one render cycle to propagate the auth state
      await page.waitForTimeout(1500);
      console.log(
        `[handleReAuthModal] Current user's keys cached + session valid — skipping modal. URL: ${page.url()}`
      );
      return false;
    }
    console.log(
      `[handleReAuthModal] Keys cached but session expired — need fresh sign-in. URL: ${page.url()}`
    );
    // Fall through to the gate/modal handling below
  }

  // EncryptionKeyGate has two paths when keys aren't in memory:
  // 1. Keys exist in DB → shows ReAuthModal overlay
  // 2. Keys missing from DB (race/slow query) → redirects to /messages/setup
  // Handle both: wait for the gate to finish checking, then react.

  // Capture browser console for CI debugging (EncryptionKeyGate logs hasKeys result)
  const consoleHandler = (msg: import('@playwright/test').ConsoleMessage) => {
    const text = msg.text();
    if (text.includes('EncryptionKeyGate') || text.includes('hasKeys')) {
      console.log(`[browser] ${text}`);
    }
  };
  page.on('console', consoleHandler);

  // Wait for EncryptionKeyGate to finish its async check (auth hydration +
  // hasKeysForUser() Supabase query). The gate renders a loading overlay
  // with data-testid="encryption-key-gate-loading" while checking. Once it
  // disappears, the gate has decided: show ReAuthModal, redirect to setup,
  // or keys are already unlocked.
  const loadingOverlay = page.locator(
    '[data-testid="encryption-key-gate-loading"]'
  );
  try {
    // First wait for the overlay to appear (page may still be loading)
    await loadingOverlay
      .waitFor({ state: 'visible', timeout: 10000 })
      .catch(() => {});
    // Then wait for it to disappear (gate finished checking)
    await loadingOverlay.waitFor({ state: 'hidden', timeout: 30000 });
    console.log(`[handleReAuthModal] Gate loading finished`);
  } catch {
    // Overlay may never appear if keys were already in memory
    console.log(
      `[handleReAuthModal] Gate overlay not detected (keys may be in memory)`
    );
  }

  console.log(`[handleReAuthModal] URL after gate: ${page.url()}`);

  // #60: no messaging-password UI. Setup redirects to /messages; gate
  // bootstraps device keys. Wait until we're on messages without the gate
  // spinner, then treat unlock as done.
  if (page.url().includes('/messages/setup')) {
    await page
      .waitForURL(/\/messages(?!\/setup)/, { timeout: 30000 })
      .catch(() => {});
    await loadingOverlay
      .waitFor({ state: 'hidden', timeout: 60000 })
      .catch(() => {});
  }

  const legacyModal = page.locator('[role="dialog"]').filter({
    hasText: /messaging password|encrypted messaging/i,
  });
  if (await legacyModal.isVisible().catch(() => false)) {
    console.warn(
      '[handleReAuthModal] Unexpected messaging-password modal after #60 — failing closed'
    );
    return false;
  }

  const hasAuthToken = await page.evaluate(() => {
    const key = Object.keys(localStorage).find(
      (k) => k.startsWith('sb-') && k.endsWith('-auth-token')
    );
    if (!key) return false;
    try {
      const session = JSON.parse(localStorage.getItem(key) || '{}');
      return !!session?.access_token;
    } catch {
      return false;
    }
  });

  if (!hasAuthToken) {
    console.log(
      `[handleReAuthModal] Session expired — no auth token. URL: ${page.url()}`
    );
    await page.goto('/sign-in', { waitUntil: 'domcontentloaded' });
    const result = await performSignIn(
      page,
      process.env.TEST_USER_PRIMARY_EMAIL || 'test@example.com',
      testPassword
    );
    if (!result.success) {
      console.error(
        `[handleReAuthModal] Fresh sign-in failed: ${result.error}`
      );
      return false;
    }
    const returnUrl = page.url().includes('/messages')
      ? page.url()
      : '/messages';
    await page.goto(returnUrl, { waitUntil: 'domcontentloaded' });
    return handleReAuthModal(page, password);
  }

  console.log(
    `[handleReAuthModal] ✓ Session ready without messaging-password UI. URL: ${page.url()}`
  );
  page.off('console', consoleHandler);
  return true;
}

/**
 * Legacy helper: /messages/setup now redirects to /messages (#60).
 * Waits for the redirect + EncryptionKeyGate bootstrap instead of filling
 * a messaging-password form.
 */
export async function handleEncryptionSetup(
  page: Page,
  _messagingPassword = TEST_PASSWORD
): Promise<boolean> {
  if (page.url().includes('/messages/setup')) {
    await page.waitForURL(/\/messages(?!\/setup)/, { timeout: 30000 });
  }
  const loadingOverlay = page.locator(
    '[data-testid="encryption-key-gate-loading"]'
  );
  await loadingOverlay
    .waitFor({ state: 'visible', timeout: 5000 })
    .catch(() => {});
  await loadingOverlay
    .waitFor({ state: 'hidden', timeout: 60000 })
    .catch(() => {});
  return page.url().includes('/messages');
}

/**
 * Click the Sign Out button in GlobalNav dropdown.
 *
 * The Sign Out button is inside the user avatar dropdown menu.
 * This helper opens the dropdown and clicks Sign Out.
 *
 * @param page - Playwright page object
 *
 * @example
 * await signOutViaDropdown(page);
 * // User is now signed out
 */
export async function signOutViaDropdown(page: Page): Promise<void> {
  // Click the avatar to open dropdown
  // Try multiple selectors since AvatarDisplay may override parent aria-label
  const avatarButton = page
    .getByLabel('User account menu')
    .or(page.locator('[aria-label*="avatar"]'));
  await avatarButton.first().click();

  // Wait for dropdown to open and click Sign Out
  const signOutButton = page.getByRole('button', { name: 'Sign Out' });
  await signOutButton.waitFor({ state: 'visible', timeout: 5000 });
  await signOutButton.click();

  // Wait for sign-out to complete (redirects to home or sign-in page).
  // Use callback: waitForURL matches full URL, not pathname.
  // Firefox may redirect to /sign-in/?returnUrl=... before settling on /.
  await page.waitForURL(
    (url) => url.pathname === '/' || url.pathname.startsWith('/sign-in'),
    { timeout: 15000 }
  );

  // Verify signed-out state. Prefer observing GlobalNav's "Log in" link
  // (formerly "Sign In"); accept either name during the rename window.
  // On WebKit under concurrent load, getSession() occasionally
  // re-resolves to a stale-but-valid session after window.location.href='/'
  // navigates, leaving GlobalNav showing authenticated links indefinitely.
  // If the Sign In link never appears within 30s, force a hard reload
  // (which reinitializes the Supabase client from scratch with the cleared
  // cookies) and re-check.
  const signInLink = page.getByRole('link', { name: /^(Sign In|Log in)$/i });
  const appeared = await signInLink
    .waitFor({ state: 'visible', timeout: 30000 })
    .then(() => true)
    .catch(() => false);
  if (!appeared) {
    // Hard reload to defeat any stale getSession that is keeping the user
    // authenticated in GlobalNav state.
    await page.reload({ waitUntil: 'domcontentloaded' });
    await signInLink.waitFor({ state: 'visible', timeout: 30000 });
  }
}

/**
 * Wait for authenticated state to fully hydrate.
 * Waits for Messages link to be visible in GlobalNav (indicates user is logged in).
 *
 * This addresses the race condition where:
 * 1. Sign-in completes and URL redirects
 * 2. But AuthContext hasn't updated yet
 * 3. GlobalNav still shows Sign In/Sign Up buttons
 *
 * Note: Sign Out button is inside a dropdown menu and not directly visible,
 * so we check for the Messages link which only appears for authenticated users.
 *
 * @param page - Playwright page object
 * @param timeout - Max time to wait (default: 15000ms)
 *
 * @example
 * await page.getByRole('button', { name: 'Sign In' }).click();
 * await waitForAuthenticatedState(page);
 * // Now user is authenticated and Messages link is visible
 */
export async function waitForAuthenticatedState(
  page: Page,
  timeout = 15000
): Promise<void> {
  // Wait for URL to not be sign-in
  await page.waitForURL((url) => !url.pathname.includes('/sign-in'), {
    timeout,
  });

  // Wait for authenticated navbar indicators
  // Try multiple indicators since layout can vary
  const authIndicators = [
    page.getByRole('link', { name: /messages/i }),
    page.getByLabel('User account menu'),
    page.locator('img[alt*="avatar"]'),
  ];

  // Wait for auth indicators first - give AuthContext time to hydrate
  // Don't race with Sign In link because SSR may briefly show unauthenticated state
  try {
    await Promise.any(
      authIndicators.map((indicator) =>
        indicator.waitFor({ state: 'visible', timeout })
      )
    );
    // Auth indicator found - we're authenticated
    return;
  } catch {
    // All auth indicators timed out - now check if we're definitively unauthenticated
    // Wait a bit for any hydration to complete
    await page.waitForLoadState('networkidle').catch(() => {});

    // Check for Log in / Sign In link AFTER page has settled
    const signInLink = page.getByRole('link', {
      name: /^(Sign In|Log in)$/i,
    });
    const isSignInVisible = await signInLink.isVisible().catch(() => false);

    if (isSignInVisible) {
      throw new Error(
        `Auth failed: Sign In link visible on ${page.url()}. User not authenticated.`
      );
    }

    // Neither auth indicators nor sign-in visible - log warning but don't fail
    // This can happen on pages that don't have GlobalNav
    console.warn(
      `waitForAuthenticatedState: No auth indicators found on ${page.url()}, but Sign In link also not visible. Assuming authenticated.`
    );
  }

  // Brief stabilization delay
  await page.waitForLoadState('domcontentloaded');
}

/**
 * Inject a Supabase session into the current page's localStorage and reload
 * so AuthContext hydrates as signed-in. Used when UI password grant is
 * blocked by Turnstile in CI (#302).
 *
 * @param landingPath - Where to land after inject. Defaults to `/`. Pass
 *   `/profile` or a `returnUrl` so tests that assert post-login location
 *   still pass (inject must leave `/sign-in` for auth hydrate helpers).
 */
export async function injectAuthSessionOnPage(
  page: Page,
  session: InjectableSession,
  landingPath: string = '/'
): Promise<void> {
  const basePath = process.env.NEXT_PUBLIC_BASE_PATH || '';
  const browserUrl =
    process.env.NEXT_PUBLIC_SUPABASE_URL ||
    process.env.SUPABASE_ADMIN_URL ||
    '';
  const supabaseHost = new URL(browserUrl).hostname.split('.')[0];
  const sbStorageKey = `sb-${supabaseHost}-auth-token`;

  const safeLanding =
    landingPath.startsWith('/') && !landingPath.startsWith('//')
      ? landingPath
      : '/';

  // Need an origin before localStorage writes work.
  await page.goto(`${basePath}/`, { waitUntil: 'domcontentloaded' });

  await page.evaluate(
    ({ key, s, barrierKey }) => {
      // Clear any leftover sign-out barrier from a prior tab (#296) so the
      // injected session is not treated as a post-logout rewrite.
      localStorage.removeItem(barrierKey);
      localStorage.setItem(
        key,
        JSON.stringify({
          access_token: s.access_token,
          refresh_token: s.refresh_token,
          expires_at: s.expires_at,
          expires_in: 3600,
          token_type: 'bearer',
          user: s.user,
        })
      );
    },
    {
      key: sbStorageKey,
      s: session,
      barrierKey: 'rd-auth-signout-barrier',
    }
  );
  // A protected landing route can bounce back to /sign-in when its auth
  // guard runs before AuthContext has read the freshly written session.
  // Retry the navigation — the client is initialised by then.
  for (let attempt = 0; attempt < 3; attempt += 1) {
    await page.goto(`${basePath}${safeLanding}`, {
      waitUntil: 'domcontentloaded',
    });
    if (!/\/sign-in/.test(page.url())) return;
    await page.waitForTimeout(500);
  }
}

/** Resolve where to land after a captcha-bypass session inject. */
function resolvePostAuthLanding(pageUrl: string): string {
  try {
    const u = new URL(pageUrl);
    if (u.pathname.includes('/sign-in')) {
      const ru = u.searchParams.get('returnUrl');
      if (ru) {
        const decoded = decodeURIComponent(ru);
        if (decoded.startsWith('/') && !decoded.startsWith('//')) {
          return decoded;
        }
      }
      // Match typical post-login default when no returnUrl.
      return '/profile';
    }
  } catch {
    /* ignore */
  }
  return '/';
}

/**
 * Sign in via the UI when possible. When Supabase Bot Protection is on,
 * production Turnstile does not solve on GitHub Actions IPs, so we obtain a
 * session via admin magic-link and inject it instead (#302).
 *
 * On the injection path SignInForm never renders: the password is not
 * checked and `rememberMe: true` is refused (see #457). Specs that
 * need the real form must skip when isSupabaseCaptchaEnforced() is true.
 *
 * @example
 * const result = await performSignIn(page, 'test@example.com', 'password');
 * if (!result.success) {
 *   throw new Error(`Sign-in failed: ${result.error}`);
 * }
 */
export async function performSignIn(
  page: Page,
  email: string,
  password: string,
  options: { rememberMe?: boolean; timeout?: number } = {}
): Promise<{ success: boolean; error?: string }> {
  const { rememberMe = false, timeout = 30000 } = options;

  // Captcha-enforced environments: skip the doomed UI path.
  if (await isSupabaseCaptchaEnforced()) {
    // Injection never renders SignInForm, so it cannot honour the checkbox.
    // Refuse loudly instead of letting a Remember Me test pass on a session
    // the helper wrote itself (#457).
    if (options.rememberMe === true) {
      return {
        success: false,
        error:
          'performSignIn: rememberMe needs the real SignInForm, but captcha is enforced so the session would be injected. Skip this test when isSupabaseCaptchaEnforced() is true (#457).',
      };
    }
    const landing = resolvePostAuthLanding(page.url());
    const obtained = await obtainAuthSession(email, password);
    if (!obtained.ok) {
      return { success: false, error: obtained.error };
    }
    await injectAuthSessionOnPage(
      page,
      {
        access_token: obtained.session.access_token,
        refresh_token: obtained.session.refresh_token,
        expires_at: obtained.session.expires_at ?? 0,
        user: obtained.session.user,
      },
      landing
    );
    try {
      await waitForAuthenticatedState(page, timeout);
      return { success: true };
    } catch {
      return {
        success: false,
        error: 'Session injected but authenticated UI did not hydrate',
      };
    }
  }

  // Dismiss cookie banner first - it can block form interactions
  await dismissCookieBanner(page);

  // Fill credentials
  await page.getByLabel('Email').fill(email);
  await page.getByLabel('Password', { exact: true }).fill(password);

  if (rememberMe) {
    await page.getByLabel('Remember Me').check();
  }

  // Turnstile: wait for a token before submit when the widget is present
  // (local runs with a working site key).
  await waitForCaptchaIfPresent(page);

  // Click sign in
  await page.getByRole('button', { name: 'Sign In' }).click();

  // Wait for EITHER redirect (success) OR error message (failure)
  try {
    // Race between success redirect and error appearance
    const result = await Promise.race([
      // Success: URL changes away from /sign-in
      page
        .waitForURL((url) => !url.pathname.includes('/sign-in'), { timeout })
        .then(() => ({ success: true as const })),

      // Failure: Alert with actual error message appears
      // Filter out page title alerts (e.g., "Sign In - RescueDogs")
      page
        .locator('[role="alert"]')
        .filter({
          hasText: /(invalid|error|failed|incorrect|wrong|denied|locked)/i,
        })
        .first()
        .waitFor({ state: 'visible', timeout })
        .then(async () => {
          const alertText = await page
            .locator('[role="alert"]')
            .filter({
              hasText: /(invalid|error|failed|incorrect|wrong|denied|locked)/i,
            })
            .first()
            .textContent();
          return {
            success: false as const,
            error: alertText || 'Unknown error',
          };
        }),
    ]);

    if (result.success) {
      // Wait for full auth hydration
      await waitForAuthenticatedState(page, timeout);
      return { success: true };
    }

    return result;
  } catch (err) {
    // Timeout - check current state
    const currentUrl = page.url();
    if (currentUrl.includes('/sign-in')) {
      // Still on sign-in page - check for error
      const alertText = await page
        .locator('[role="alert"]')
        .first()
        .textContent()
        .catch(() => null);

      return {
        success: false,
        error: alertText || 'Sign-in timed out (still on sign-in page)',
      };
    }

    // Not on sign-in but auth didn't hydrate
    return {
      success: false,
      error: `Auth hydration timeout at ${currentUrl}`,
    };
  }
}

/**
 * Fill a MessageInput textarea and wait for React to process the value.
 *
 * MessageInput is a controlled component (value={message}, onChange).
 * Playwright's fill() dispatches an input event, but React batches state
 * updates asynchronously. Without waiting, clicking Send immediately after
 * fill reads stale state ("") and triggers "Message cannot be empty".
 *
 * Waits for the #char-count element to reflect the new message length,
 * which proves React has processed the fill and updated component state.
 */
export async function fillMessageInput(
  page: Page,
  text: string
): Promise<void> {
  const messageInput = page.getByRole('textbox', { name: /Message input/i });
  await expect(messageInput).toBeEnabled({ timeout: 15000 });
  await messageInput.fill(text);

  // WebKit sometimes doesn't trigger React's onChange from fill().
  // Dispatch an input event manually to ensure React processes the value.
  await messageInput.dispatchEvent('input', { bubbles: true });

  // Wait for React to process the fill — char count updates when state changes
  await page.waitForFunction(
    (expectedLen) => {
      const counter = document.getElementById('char-count');
      if (!counter) return false;
      return counter.textContent?.includes(String(expectedLen));
    },
    text.length,
    { timeout: 10000 }
  );
}

/**
 * Delete old messages between two users via admin API.
 *
 * Conversations accumulate messages across CI runs. At 100+ messages,
 * MessageThread enables virtual scrolling and newly-sent messages are
 * appended outside the virtual viewport — Playwright's getByText()
 * can't find them because they're not rendered in the DOM.
 *
 * Call this in test.beforeAll() before any messaging tests.
 */
export async function cleanupOldMessages(
  userAEmail: string,
  userBEmail: string
): Promise<void> {
  const admin = getAdminClient();
  if (!admin) return;
  const userA = await getUserByEmail(userAEmail);
  const userB = await getUserByEmail(userBEmail);
  if (!userA || !userB) return;
  const { error } = await admin
    .from('messages')
    .delete()
    .or(`sender_id.eq.${userA.id},sender_id.eq.${userB.id}`);
  if (error) {
    console.warn('cleanupOldMessages: failed:', error.message);
  } else {
    console.log('✓ Old messages cleaned up');
  }
}

/**
 * A self-contained, static message-thread fixture for the messaging-scroll
 * test (issue #109).
 *
 * WHY this exists / why it doesn't just reuse the shared users:
 * Every messaging spec calls cleanupOldMessages() in beforeAll, which does
 * `DELETE FROM messages WHERE sender_id IN (PRIMARY, TERTIARY)`. That cleanup
 * is deliberate — it keeps the shared conversation under 100 messages so the
 * MessageThread virtualizer doesn't hide other specs' newly-sent messages.
 * But messaging-scroll needs the OPPOSITE: a thread tall enough to scroll. Any
 * messages it seeds into the shared conversation get wiped by those cleanups.
 *
 * The fix is an isolated fixture: a throwaway user whose `sender_id` is NEVER
 * named in any cleanupOldMessages call, in its own private conversation with
 * PRIMARY, with a FIXED count of messages. Nothing else can see or delete it;
 * the count never drifts across CI runs. Tear it down in afterAll via
 * deleteScrollFixture() (cascades messages + conversation).
 *
 * The fixture user is given a public key so getMessageHistory doesn't hit its
 * "other user has no public key → return []" path. Messages use placeholder
 * encrypted_content (the viewer can't decrypt them, so each renders as an
 * "Encrypted with previous keys" bubble) — which is still a real, visible,
 * height-producing bubble. A scroll test only needs height, not readable text.
 *
 * @returns the throwaway user id and conversation id, or null on failure.
 */
export interface ScrollFixture {
  fixtureUserId: string;
  conversationId: string;
}

const SCROLL_FIXTURE_MARKER = '-scroll-fixture';

async function seedScrollFixtureOrNull(
  viewerEmail: string,
  messageCount = 30
): Promise<ScrollFixture | null> {
  const admin = getAdminClient();
  if (!admin) return null;

  const viewer = await getUserByEmail(viewerEmail);
  if (!viewer) {
    console.warn('seedScrollFixture: viewer not found:', viewerEmail);
    return null;
  }

  // 1. Create the throwaway partner (unique email → no collision, no other
  //    spec references it, so no cleanupOldMessages ever deletes its messages).
  //    The username MUST satisfy user_profiles' CHECK (length 3..30) — the
  //    default email-prefix username overflows for long plus-aliased emails,
  //    so pass a short explicit one.
  const fixtureEmail = generateTestEmail('scroll-fixture');
  const fixturePassword = 'ScrollFixturePass123!';
  const fixtureUsername = `scrollfix${Date.now().toString().slice(-8)}`;
  const fixtureUser = await createTestUser(fixtureEmail, fixturePassword, {
    username: fixtureUsername,
  });
  if (!fixtureUser) {
    console.warn('seedScrollFixture: failed to create fixture user');
    return null;
  }

  // 2. Give the fixture user a public key so the viewer's getMessageHistory
  //    can derive a shared secret instead of returning an empty thread.
  const keysOk = await ensureEncryptionKeys(fixtureEmail, fixturePassword);
  if (!keysOk) {
    console.warn('seedScrollFixture: failed to create fixture keys');
    await deleteTestUser(fixtureUser.id);
    return null;
  }

  // 3. Create the private conversation (canonical sorted participant order).
  const [p1, p2] =
    viewer.id < fixtureUser.id
      ? [viewer.id, fixtureUser.id]
      : [fixtureUser.id, viewer.id];
  const { data: conversation, error: convError } = await admin
    .from('conversations')
    .insert({ participant_1_id: p1, participant_2_id: p2 })
    .select('id')
    .single();
  if (convError || !conversation) {
    console.warn(
      'seedScrollFixture: failed to create conversation:',
      convError?.message
    );
    await deleteTestUser(fixtureUser.id);
    return null;
  }
  const conversationId = conversation.id as string;

  // 4. Insert a FIXED number of messages, alternating sender, timestamps
  //    spread backwards so it reads like a real history.
  const senders = [viewer.id, fixtureUser.id];
  const now = Date.now();
  const rows = Array.from({ length: messageCount }, (_, i) => ({
    conversation_id: conversationId,
    sender_id: senders[i % 2],
    encrypted_content: `msg-${i + 1}${SCROLL_FIXTURE_MARKER}`,
    initialization_vector: `iv-${i + 1}`,
    sequence_number: i + 1,
    created_at: new Date(
      now - (messageCount - 1 - i) * 5 * 60 * 1000
    ).toISOString(),
  }));
  const { error: insertError } = await admin.from('messages').insert(rows);
  if (insertError) {
    console.warn('seedScrollFixture: insert failed:', insertError.message);
    await deleteTestUser(fixtureUser.id);
    return null;
  }

  await admin
    .from('conversations')
    .update({ last_message_at: new Date(now).toISOString() })
    .eq('id', conversationId);

  console.log(
    `✓ Scroll fixture: ${messageCount} messages in conversation ${conversationId} (fixture user ${fixtureUser.id})`
  );
  return { fixtureUserId: fixtureUser.id, conversationId };
}

/**
 * seedScrollFixture, throwing instead of returning null. A seed that cannot run is a
 * failed test, not a skip: callers used to turn null into test.skip(!fixture),
 * which hid a broken seed or a missing admin key behind a green run. The
 * reason is in the console.warn lines the seed logs just before it gives up.
 */
export async function seedScrollFixture(
  viewerEmail: string,
  messageCount = 30
): Promise<ScrollFixture> {
  const seeded = await seedScrollFixtureOrNull(viewerEmail, messageCount);
  if (!seeded) {
    throw new Error(
      'seedScrollFixture: seed failed (admin client unavailable or a Supabase call failed; see the warning above)'
    );
  }
  return seeded;
}

/**
 * Tear down the scroll fixture created by seedScrollFixture(). Deleting the
 * throwaway user cascade-deletes its conversation and messages (FK ON DELETE
 * CASCADE), so nothing is left behind. Safe to call with null.
 */
export async function deleteScrollFixture(
  fixture: ScrollFixture | null
): Promise<void> {
  if (!fixture) return;
  await deleteTestUser(fixture.fixtureUserId);
  console.log('✓ Scroll fixture torn down');
}

/**
 * A FULLY isolated conversation: BOTH the viewer and the partner are throwaway
 * users created just for this test (unique emails no cleanupOldMessages touches),
 * plus a private conversation and an optional pre-seeded message history. Unlike
 * {@link seedScrollFixture} — which isolates only the partner and reuses the
 * shared PRIMARY viewer — this gives every test its own viewer identity, so
 * tests can run in parallel (workers>1) without racing shared users/state.
 *
 * `viewerSession` is the viewer's auth session, ready to inject into the browser
 * via localStorage (see the offline-queue-sync.spec.ts pattern) so the test
 * authenticates as the throwaway viewer instead of the shared storageState.
 *
 * Spike for #116 Phase 2 (workers>1 messaging E2E).
 */
/**
 * A throwaway user's auth session, ready to inject into a browser via
 * localStorage so the page authenticates as that user (see {@link openAsViewer}).
 */
export interface InjectableSession {
  access_token: string;
  refresh_token: string;
  expires_at: number;
  user: object;
}

export interface IsolatedConversation {
  viewer: TestUser;
  partner: TestUser;
  conversationId: string;
  /** Inject into a browser to open the conversation AS the viewer. */
  viewerSession: InjectableSession;
  /**
   * Inject into a SECOND browser context to open the conversation AS the
   * partner — needed for bidirectional tests (A sends, B receives/replies).
   */
  partnerSession: InjectableSession;
}

/**
 * Create a fully isolated viewer + partner + conversation for one test.
 *
 * @param messageCount  0 = empty conversation (test posts its own messages);
 *                      >0 = pre-seed that many placeholder messages.
 * @param opts.viewerPrefix / partnerPrefix  short email/username prefixes.
 *
 * Encryption keys are derived through the normal path (ensureEncryptionKeys →
 * Argon2id at ARGON2_CONFIG.TIME_COST=3, UNCHANGED — never lower it, it breaks
 * stored-key verification). Returns null if the admin client is unavailable.
 */
async function seedIsolatedConversationOrNull(
  messageCount = 0,
  opts?: { viewerPrefix?: string; partnerPrefix?: string }
): Promise<IsolatedConversation | null> {
  const admin = getAdminClient();
  if (!admin) return null;

  const viewerPrefix = opts?.viewerPrefix ?? 'iso-viewer';
  const partnerPrefix = opts?.partnerPrefix ?? 'iso-partner';
  const stamp = Date.now().toString().slice(-8);

  // Helper: create a throwaway user + encryption keys. Username must satisfy
  // user_profiles' CHECK (length 3..30), so pass a short explicit one.
  const makeUser = async (
    prefix: string,
    userTag: string
  ): Promise<TestUser | null> => {
    const email = generateTestEmail(prefix);
    const user = await createTestUser(email, DEFAULT_TEST_PASSWORD, {
      username: `${userTag}${stamp}`,
    });
    if (!user) {
      console.warn(`seedIsolatedConversation: failed to create ${userTag}`);
      return null;
    }
    const keysOk = await ensureEncryptionKeys(email, DEFAULT_TEST_PASSWORD);
    if (!keysOk) {
      console.warn(`seedIsolatedConversation: failed to key ${userTag}`);
      await deleteTestUser(user.id);
      return null;
    }
    return user;
  };

  // 1. Throwaway viewer + partner (both keyed at TIME_COST=3).
  const viewer = await makeUser(viewerPrefix, 'isov');
  if (!viewer) return null;
  const partner = await makeUser(partnerPrefix, 'isop');
  if (!partner) {
    await deleteTestUser(viewer.id);
    return null;
  }

  // 2. Auth sessions for BOTH users, for browser localStorage injection. Uses
  //    the anon key against the same admin-reachable URL.
  const anonUrl =
    process.env.SUPABASE_ADMIN_URL || process.env.NEXT_PUBLIC_SUPABASE_URL;
  const anonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  if (!anonUrl || !anonKey) {
    console.warn('seedIsolatedConversation: anon URL/key not configured');
    await deleteTestUser(viewer.id);
    await deleteTestUser(partner.id);
    return null;
  }
  const signInUser = async (
    user: TestUser
  ): Promise<InjectableSession | null> => {
    const result = await obtainAuthSession(user.email, user.password);
    if (!result.ok) {
      console.warn(
        `seedIsolatedConversation: sign-in failed for ${user.email}:`,
        result.error
      );
      return null;
    }
    return {
      access_token: result.session.access_token,
      refresh_token: result.session.refresh_token,
      expires_at: result.session.expires_at ?? 0,
      user: result.session.user,
    };
  };

  const viewerSession = await signInUser(viewer);
  const partnerSession = viewerSession ? await signInUser(partner) : null;
  if (!viewerSession || !partnerSession) {
    await deleteTestUser(viewer.id);
    await deleteTestUser(partner.id);
    return null;
  }

  // 3. Private conversation (canonical sorted participant order).
  const [p1, p2] =
    viewer.id < partner.id ? [viewer.id, partner.id] : [partner.id, viewer.id];
  const { data: conversation, error: convError } = await admin
    .from('conversations')
    .insert({ participant_1_id: p1, participant_2_id: p2 })
    .select('id')
    .single();
  if (convError || !conversation) {
    console.warn(
      'seedIsolatedConversation: conversation insert failed:',
      convError?.message
    );
    await deleteTestUser(viewer.id);
    await deleteTestUser(partner.id);
    return null;
  }
  const conversationId = conversation.id as string;

  // 4. Optional pre-seeded history (placeholder content, alternating senders).
  if (messageCount > 0) {
    const senders = [viewer.id, partner.id];
    const now = Date.now();
    const rows = Array.from({ length: messageCount }, (_, i) => ({
      conversation_id: conversationId,
      sender_id: senders[i % 2],
      encrypted_content: `iso-msg-${i + 1}`,
      initialization_vector: `iv-${i + 1}`,
      sequence_number: i + 1,
      created_at: new Date(
        now - (messageCount - 1 - i) * 5 * 60 * 1000
      ).toISOString(),
    }));
    const { error: insertError } = await admin.from('messages').insert(rows);
    if (insertError) {
      console.warn(
        'seedIsolatedConversation: message insert failed:',
        insertError.message
      );
      await deleteTestUser(viewer.id);
      await deleteTestUser(partner.id);
      return null;
    }
    await admin
      .from('conversations')
      .update({ last_message_at: new Date(now).toISOString() })
      .eq('id', conversationId);
  }

  console.log(
    `✓ Isolated conversation ${conversationId} (viewer ${viewer.id}, partner ${partner.id}, ${messageCount} msgs)`
  );
  return {
    viewer,
    partner,
    conversationId,
    viewerSession,
    partnerSession,
  };
}

/**
 * seedIsolatedConversation, throwing instead of returning null. A seed that cannot run is a
 * failed test, not a skip: callers used to turn null into test.skip(!fixture),
 * which hid a broken seed or a missing admin key behind a green run. The
 * reason is in the console.warn lines the seed logs just before it gives up.
 */
export async function seedIsolatedConversation(
  messageCount = 0,
  opts?: { viewerPrefix?: string; partnerPrefix?: string }
): Promise<IsolatedConversation> {
  const seeded = await seedIsolatedConversationOrNull(messageCount, opts);
  if (!seeded) {
    throw new Error(
      'seedIsolatedConversation: seed failed (admin client unavailable or a Supabase call failed; see the warning above)'
    );
  }
  return seeded;
}

/**
 * Tear down an isolated conversation. Deleting both throwaway users
 * cascade-deletes the conversation + messages (FK ON DELETE CASCADE). Safe with
 * null. See {@link seedIsolatedConversation}.
 */
export async function deleteIsolatedConversation(
  fixture: IsolatedConversation | null
): Promise<void> {
  if (!fixture) return;
  await deleteTestUser(fixture.viewer.id);
  await deleteTestUser(fixture.partner.id);
  console.log('✓ Isolated conversation torn down');
}

/** A browser context opened as one participant of an isolated conversation. */
export interface OpenedParticipant {
  page: Page;
  context: import('@playwright/test').BrowserContext;
  close: () => Promise<void>;
}

/**
 * Open a fresh browser context authenticated as the given throwaway `session`,
 * landing on `conversationId` with encryption unlocked.
 *
 * This is the lower-level primitive behind {@link openAsViewer} /
 * {@link openAsPartner}. Instead of relying on the shared `storageState` (the
 * PRIMARY user every serial test races over), each test injects ITS OWN
 * throwaway session into localStorage — that is what lets messaging specs run
 * in parallel (workers>1) without contention.
 *
 * The Supabase auth-storage key derives from the BROWSER's Supabase URL
 * (`NEXT_PUBLIC_SUPABASE_URL`), which on local Docker differs from the
 * in-container admin URL — see {@link seedIsolatedConversation}.
 *
 * Always `await close()` in a `finally` (or close the context in `afterEach`)
 * so parallel workers don't leak contexts.
 */
export async function openConversationAs(
  browser: Browser,
  session: InjectableSession,
  conversationId: string
): Promise<OpenedParticipant> {
  const basePath = process.env.NEXT_PUBLIC_BASE_PATH || '';
  const { page, context, close } = await openAuthedPage(browser, session);

  // Navigate to the isolated conversation and unlock encryption keys. The
  // ReAuthModal appears because IndexedDB has no cached CryptoKey for this fresh
  // throwaway user; handleReAuthModal re-derives them (Argon2id, TIME_COST=3).
  await page.goto(`${basePath}/messages?conversation=${conversationId}`, {
    waitUntil: 'domcontentloaded',
  });
  await dismissCookieBanner(page);
  await handleReAuthModal(page, DEFAULT_TEST_PASSWORD);
  await page.waitForSelector('[data-testid="message-thread"]', {
    state: 'visible',
    timeout: 60000,
  });

  // #126 guard: assert this user ended up with exactly one live encryption key.
  // See expectSingleLiveKey for why that invariant matters and why it is safe.
  const userId = (session.user as { id?: string })?.id;
  if (userId) await expectSingleLiveKey(userId);

  return { page, context, close };
}

/**
 * Open a fresh browser context authenticated as the given throwaway `session`,
 * landing on `/` with the session injected — but WITHOUT navigating to a
 * conversation or unlocking encryption keys. For specs that drive non-thread
 * UI (e.g. the connections tab in friend-requests). The caller navigates and
 * calls `handleReAuthModal` itself if/when it reaches a thread.
 *
 * See {@link openConversationAs} for the session-injection rationale.
 */
export async function openAuthedPage(
  browser: Browser,
  session: InjectableSession
): Promise<OpenedParticipant> {
  const basePath = process.env.NEXT_PUBLIC_BASE_PATH || '';
  const context = await browser.newContext({
    storageState: { cookies: [], origins: [] },
  });
  const page = await context.newPage();

  // The browser talks to Supabase via NEXT_PUBLIC_SUPABASE_URL (in-container
  // Chromium → host.docker.internal locally; the real cloud URL in CI). The
  // localStorage auth key is `sb-<first-host-label>-auth-token`.
  const browserUrl =
    process.env.NEXT_PUBLIC_SUPABASE_URL ||
    process.env.SUPABASE_ADMIN_URL ||
    '';
  const supabaseHost = new URL(browserUrl).hostname.split('.')[0];
  const sbStorageKey = `sb-${supabaseHost}-auth-token`;

  await page.goto(`${basePath}/`);
  await page.waitForLoadState('domcontentloaded');
  await page.evaluate(
    ({ key, s }) => {
      localStorage.setItem(
        key,
        JSON.stringify({
          access_token: s.access_token,
          refresh_token: s.refresh_token,
          expires_at: s.expires_at,
          expires_in: 3600,
          token_type: 'bearer',
          user: s.user,
        })
      );
    },
    { key: sbStorageKey, s: session }
  );
  // Reload so Supabase picks up the injected session on init.
  await page.reload();
  await page.waitForLoadState('domcontentloaded');

  return { page, context, close: () => context.close() };
}

/**
 * Open the isolated conversation AS the viewer. The single conversion primitive
 * for #116 Phase 2 — see {@link openConversationAs}.
 */
export async function openAsViewer(
  browser: Browser,
  fixture: IsolatedConversation
): Promise<OpenedParticipant> {
  return openConversationAs(
    browser,
    fixture.viewerSession,
    fixture.conversationId
  );
}

/**
 * Open the isolated conversation AS the partner (a second browser context), for
 * bidirectional tests where the viewer sends and the partner receives/replies.
 */
export async function openAsPartner(
  browser: Browser,
  fixture: IsolatedConversation
): Promise<OpenedParticipant> {
  return openConversationAs(
    browser,
    fixture.partnerSession,
    fixture.conversationId
  );
}

/**
 * #126 regression guard: every isolated user must end up with EXACTLY ONE live
 * (non-revoked) `user_encryption_keys` row once their page has opened.
 *
 * This is the invariant #126 violated. EncryptionKeyGate's effect re-fired on every
 * new `user` object identity and ensureKeysForSession had no single-flight guard, so
 * each re-fire revoked all live rows and inserted a fresh RANDOM device key. In CI,
 * 62 of 74 opens ended with THREE live rows created within ~17ms; a peer that read the
 * recipient's public key mid-race encrypted to a key superseded moments later, and
 * that ciphertext is permanently undecryptable.
 *
 * After the fix (single-flight + `user?.id` effect dep) the observed count was
 * `live=1` in 124/124 opens across two consecutive runs — so asserting it is safe and
 * a violation is a genuine regression, not noise.
 *
 * Polls briefly rather than sampling once, because the row is committed asynchronously
 * by the gate's bootstrap; a real regression (2+ rows) never converges to 1, so this
 * still fails loudly. Silently skipped when no admin client is configured (the same
 * condition under which seedIsolatedConversation returns null and specs skip).
 */
export async function expectSingleLiveKey(
  userId: string,
  opts: { timeoutMs?: number; pollMs?: number } = {}
): Promise<void> {
  const admin = getAdminClient();
  if (!admin) return;
  const { timeoutMs = 10000, pollMs = 250 } = opts;

  const liveRows = async () => {
    const { data } = await admin
      .from('user_encryption_keys')
      .select('encryption_salt, created_at')
      .eq('user_id', userId)
      .eq('revoked', false)
      .order('created_at', { ascending: false });
    return (data ?? []) as Array<{
      encryption_salt: string | null;
      created_at: string;
    }>;
  };

  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const deadline = Date.now() + timeoutMs;
  let rows = await liveRows();
  while (rows.length !== 1 && Date.now() < deadline) {
    await sleep(pollMs);
    rows = await liveRows();
  }

  expect(
    rows.length,
    `#126 regression: user ${userId.slice(0, 8)} has ${rows.length} live encryption keys, ` +
      `expected exactly 1. Concurrent key bootstraps are minting duplicate device keys again, ` +
      `which makes messages encrypted to a superseded key permanently undecryptable. ` +
      `Rows: ${JSON.stringify(rows.map((r) => ({ salt: r.encryption_salt?.slice(0, 12), at: r.created_at })))}`
  ).toBe(1);
}

/**
 * Create a throwaway user (keyed at TIME_COST=3) and sign it in, returning the
 * user + an InjectableSession for browser injection. Shared building block for
 * the isolated-fixture seeders. Returns null on any failure (caller cleans up).
 */
async function createKeyedUserWithSession(
  prefix: string,
  userTag: string,
  stamp: string
): Promise<{
  user: TestUser;
  session: InjectableSession;
  displayName: string;
} | null> {
  const email = generateTestEmail(prefix);
  const displayName = `${userTag}${stamp}`;
  const user = await createTestUser(email, DEFAULT_TEST_PASSWORD, {
    username: displayName,
  });
  if (!user) {
    console.warn(`createKeyedUserWithSession: failed to create ${userTag}`);
    return null;
  }
  // A DB trigger auto-creates the user_profiles row on signup, so
  // createTestUser's createUserProfile() early-returns ("already exists") and
  // never sets display_name — leaving it null and the user UNsearchable
  // (UserSearch matches display_name). Set it explicitly here so isolated
  // users are findable (required by friend-requests / group-chat).
  const admin = getAdminClient();
  if (admin) {
    await admin
      .from('user_profiles')
      .update({ username: displayName, display_name: displayName })
      .eq('id', user.id);
  }
  const keysOk = await ensureEncryptionKeys(email, DEFAULT_TEST_PASSWORD);
  if (!keysOk) {
    console.warn(`createKeyedUserWithSession: failed to key ${userTag}`);
    await deleteTestUser(user.id);
    return null;
  }

  const anonUrl =
    process.env.SUPABASE_ADMIN_URL || process.env.NEXT_PUBLIC_SUPABASE_URL;
  const anonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  if (!anonUrl || !anonKey) {
    console.warn('createKeyedUserWithSession: anon URL/key not configured');
    await deleteTestUser(user.id);
    return null;
  }
  const result = await obtainAuthSession(user.email, user.password);
  if (!result.ok) {
    console.warn(
      `createKeyedUserWithSession: sign-in failed for ${user.email}:`,
      result.error
    );
    await deleteTestUser(user.id);
    return null;
  }
  return {
    user,
    displayName,
    session: {
      access_token: result.session.access_token,
      refresh_token: result.session.refresh_token,
      expires_at: result.session.expires_at ?? 0,
      user: result.session.user,
    },
  };
}

/**
 * A fully isolated pair of throwaway users plus a {@link user_connections} row
 * at a chosen status — for friend-request specs that mutate connection state.
 * Both users are keyed at TIME_COST=3 and have sessions for browser injection.
 *
 * `requesterDisplayName` / `addresseeDisplayName` are the users' searchable
 * display names (UserSearch searches by display_name, not email).
 */
export interface IsolatedConnection {
  requester: TestUser;
  addressee: TestUser;
  connectionId: string;
  requesterSession: InjectableSession;
  addresseeSession: InjectableSession;
  requesterDisplayName: string;
  addresseeDisplayName: string;
}

/**
 * Create a fully isolated requester + addressee for one test, optionally with a
 * connection row.
 *
 * @param status  'pending' (default) so the test can accept/decline it,
 *                'accepted'/'blocked'/'declined' to start in that state, or
 *                'none' to create the two users WITHOUT a connection row (for
 *                tests that send the request via the UI). When 'none',
 *                `connectionId` is the empty string.
 * Returns null if the admin client / anon key is unavailable.
 */
async function seedIsolatedConnectionOrNull(
  status: 'pending' | 'accepted' | 'blocked' | 'declined' | 'none' = 'pending',
  opts?: { requesterPrefix?: string; addresseePrefix?: string }
): Promise<IsolatedConnection | null> {
  const admin = getAdminClient();
  if (!admin) return null;

  const stamp = Date.now().toString().slice(-8);
  const requesterPrefix = opts?.requesterPrefix ?? 'iso-req';
  const addresseePrefix = opts?.addresseePrefix ?? 'iso-add';

  const requester = await createKeyedUserWithSession(
    requesterPrefix,
    'isor',
    stamp
  );
  if (!requester) return null;
  const addressee = await createKeyedUserWithSession(
    addresseePrefix,
    'isoa',
    stamp
  );
  if (!addressee) {
    await deleteTestUser(requester.user.id);
    return null;
  }

  let connectionId = '';
  if (status !== 'none') {
    const { data: connection, error: connError } = await admin
      .from('user_connections')
      .insert({
        requester_id: requester.user.id,
        addressee_id: addressee.user.id,
        status,
      })
      .select('id')
      .single();
    if (connError || !connection) {
      console.warn(
        'seedIsolatedConnection: connection insert failed:',
        connError?.message
      );
      await deleteTestUser(requester.user.id);
      await deleteTestUser(addressee.user.id);
      return null;
    }
    connectionId = connection.id as string;
  }

  console.log(
    `✓ Isolated connection (${status}; requester ${requester.user.id}, addressee ${addressee.user.id})`
  );
  return {
    requester: requester.user,
    addressee: addressee.user,
    connectionId,
    requesterSession: requester.session,
    addresseeSession: addressee.session,
    requesterDisplayName: requester.displayName,
    addresseeDisplayName: addressee.displayName,
  };
}

/**
 * seedIsolatedConnection, throwing instead of returning null. A seed that cannot run is a
 * failed test, not a skip: callers used to turn null into test.skip(!fixture),
 * which hid a broken seed or a missing admin key behind a green run. The
 * reason is in the console.warn lines the seed logs just before it gives up.
 */
export async function seedIsolatedConnection(
  status: 'pending' | 'accepted' | 'blocked' | 'declined' | 'none' = 'pending',
  opts?: { requesterPrefix?: string; addresseePrefix?: string }
): Promise<IsolatedConnection> {
  const seeded = await seedIsolatedConnectionOrNull(status, opts);
  if (!seeded) {
    throw new Error(
      'seedIsolatedConnection: seed failed (admin client unavailable or a Supabase call failed; see the warning above)'
    );
  }
  return seeded;
}

/**
 * Tear down an isolated connection. Deleting both throwaway users cascade-deletes
 * the connection (FK ON DELETE CASCADE). Safe with null.
 */
export async function deleteIsolatedConnection(
  fixture: IsolatedConnection | null
): Promise<void> {
  if (!fixture) return;
  await deleteTestUser(fixture.requester.id);
  await deleteTestUser(fixture.addressee.id);
  console.log('✓ Isolated connection torn down');
}

/** One participant of an isolated group conversation. */
export interface IsolatedGroupParticipant {
  user: TestUser;
  session: InjectableSession;
}

/**
 * A fully isolated group conversation: N throwaway users (all keyed at
 * TIME_COST=3, with sessions) and one group conversation they all belong to.
 */
export interface IsolatedGroup {
  participants: IsolatedGroupParticipant[];
  conversationId: string;
}

/**
 * Create a fully isolated group of `participantCount` throwaway users plus a
 * group conversation containing all of them. For the group-chat spec.
 *
 * The conversation is created with is_group=true and the creator as
 * participant_1; remaining members are added via conversation_participants
 * (falls back gracefully if that table is absent on older schemas). Returns null
 * if the admin client / anon key is unavailable or the conversation can't be made.
 */
async function seedIsolatedGroupOrNull(
  participantCount = 3,
  opts?: { prefix?: string }
): Promise<IsolatedGroup | null> {
  const admin = getAdminClient();
  if (!admin) return null;
  if (participantCount < 2) {
    console.warn('seedIsolatedGroup: participantCount must be >= 2');
    return null;
  }

  const stamp = Date.now().toString().slice(-8);
  const prefix = opts?.prefix ?? 'iso-grp';
  const participants: IsolatedGroupParticipant[] = [];

  const cleanup = async () => {
    for (const p of participants) await deleteTestUser(p.user.id);
  };

  for (let i = 0; i < participantCount; i++) {
    const made = await createKeyedUserWithSession(
      `${prefix}${i}`,
      `isog${i}`,
      stamp
    );
    if (!made) {
      await cleanup();
      return null;
    }
    participants.push({ user: made.user, session: made.session });
  }

  // Group conversation: per the CHK023 constraint, is_group=true REQUIRES
  // participant_1_id/participant_2_id NULL and created_by NOT NULL. Membership
  // lives in conversation_members (the creator is the 'owner').
  const creatorId = participants[0].user.id;
  const { data: conversation, error: convError } = await admin
    .from('conversations')
    .insert({
      is_group: true,
      participant_1_id: null,
      participant_2_id: null,
      created_by: creatorId,
      group_name: `iso-group-${stamp}`,
    })
    .select('id')
    .single();
  if (convError || !conversation) {
    console.warn(
      'seedIsolatedGroup: conversation insert failed:',
      convError?.message
    );
    await cleanup();
    return null;
  }
  const conversationId = conversation.id as string;

  // Register every member in conversation_members (creator = owner).
  const memberRows = participants.map((p, i) => ({
    conversation_id: conversationId,
    user_id: p.user.id,
    role: i === 0 ? 'owner' : 'member',
  }));
  const { error: memberError } = await admin
    .from('conversation_members')
    .insert(memberRows);
  if (memberError) {
    console.warn(
      'seedIsolatedGroup: conversation_members insert failed:',
      memberError.message
    );
    await admin.from('conversations').delete().eq('id', conversationId);
    await cleanup();
    return null;
  }

  console.log(
    `✓ Isolated group ${conversationId} (${participantCount} members)`
  );
  return { participants, conversationId };
}

/**
 * seedIsolatedGroup, throwing instead of returning null. A seed that cannot run is a
 * failed test, not a skip: callers used to turn null into test.skip(!fixture),
 * which hid a broken seed or a missing admin key behind a green run. The
 * reason is in the console.warn lines the seed logs just before it gives up.
 */
export async function seedIsolatedGroup(
  participantCount = 3,
  opts?: { prefix?: string }
): Promise<IsolatedGroup> {
  const seeded = await seedIsolatedGroupOrNull(participantCount, opts);
  if (!seeded) {
    throw new Error(
      'seedIsolatedGroup: seed failed (admin client unavailable or a Supabase call failed; see the warning above)'
    );
  }
  return seeded;
}

/**
 * Tear down an isolated group. Unlike a 1:1 conversation (cascade-deleted via
 * its participant FKs), a group's `conversations.created_by` is a plain
 * reference with NO ON DELETE CASCADE, so deleting members alone orphans the
 * conversation. Delete the conversation row explicitly FIRST (cascading
 * conversation_members + messages + group_keys), then the users. Safe with null.
 */
export async function deleteIsolatedGroup(
  fixture: IsolatedGroup | null
): Promise<void> {
  if (!fixture) return;
  const admin = getAdminClient();
  if (admin) {
    await admin.from('conversations').delete().eq('id', fixture.conversationId);
  }
  for (const p of fixture.participants) await deleteTestUser(p.user.id);
  console.log('✓ Isolated group torn down');
}

/** A live subscription status the dup-guard treats as occupying the one slot. */
export type LiveSubscriptionStatus = 'active' | 'past_due' | 'grace_period';
export type SubscriptionStatus =
  | LiveSubscriptionStatus
  | 'canceled'
  | 'expired';

/**
 * A throwaway user plus one seeded `subscriptions` row, with a session for
 * browser injection — for subscription specs that assert UI driven by a real
 * row (grace-period countdown, cancel, the one-live-per-user guard). Mirrors
 * {@link IsolatedConnection}.
 */
export interface IsolatedSubscription {
  user: TestUser;
  session: InjectableSession;
  subscriptionId: string;
  /** The row's `grace_period_expires` (YYYY-MM-DD) when status is grace_period. */
  gracePeriodExpires?: string;
}

/**
 * Create a fully isolated throwaway user plus one `subscriptions` row at the
 * given status. No payment provider is involved — the row is inserted directly
 * with the service-role key (the same path the #5 webhooks use), so this needs
 * NO Stripe/PayPal credentials.
 *
 * @param status            subscription status to seed (default 'grace_period').
 * @param opts.provider     'stripe' (default) | 'paypal'.
 * @param opts.graceDays    days from today for `grace_period_expires` when the
 *                          status is grace_period/past_due (default 5).
 *
 * Throws if the admin client / anon key is unavailable: a seed that cannot
 * run is a failed test, not a skip. Tear down with
 * {@link deleteIsolatedSubscription} — the subscriptions FK is NO ACTION (not
 * cascade) and deleteTestUser does not touch subscriptions, so the row MUST be
 * deleted before the user or the auth-user delete fails on the FK.
 */
export async function seedIsolatedSubscription(
  status: SubscriptionStatus = 'grace_period',
  opts?: {
    provider?: 'stripe' | 'paypal';
    graceDays?: number;
    prefix?: string;
  }
): Promise<IsolatedSubscription> {
  const admin = requireAdminClient('seedIsolatedSubscription');

  const stamp = Date.now().toString().slice(-8);
  const provider = opts?.provider ?? 'stripe';
  const prefix = opts?.prefix ?? 'iso-sub';

  const created = await createKeyedUserWithSession(prefix, 'isos', stamp);
  if (!created) {
    throw new Error('seedIsolatedSubscription: could not create the test user');
  }

  // grace_period_expires is a TEXT YYYY-MM-DD; only meaningful for the
  // grace_period / past_due states the UI renders a countdown for.
  const needsGrace = status === 'grace_period' || status === 'past_due';
  const graceDays = opts?.graceDays ?? 5;
  const gracePeriodExpires = needsGrace
    ? new Date(Date.now() + graceDays * 86_400_000).toISOString().split('T')[0]
    : undefined;

  const { data: row, error } = await admin
    .from('subscriptions')
    .insert({
      template_user_id: created.user.id,
      provider,
      // Unique per row (subscriptions.provider_subscription_id is UNIQUE).
      provider_subscription_id: `iso_sub_${provider}_${stamp}`,
      customer_email: created.user.email,
      plan_amount: 999, // $9.99, satisfies CHECK (>= 100)
      plan_interval: 'month',
      status,
      failed_payment_count: needsGrace ? 1 : 0,
      ...(gracePeriodExpires
        ? { grace_period_expires: gracePeriodExpires }
        : {}),
    })
    .select('id')
    .single();

  if (error || !row) {
    await deleteTestUser(created.user.id);
    throw new Error(
      `seedIsolatedSubscription: subscription insert failed: ${error?.message}`
    );
  }

  console.log(
    `✓ Isolated subscription ${row.id} (${status}; user ${created.user.id})`
  );
  return {
    user: created.user,
    session: created.session,
    subscriptionId: row.id as string,
    gracePeriodExpires: gracePeriodExpires,
  };
}

/**
 * Tear down an isolated subscription. Deletes ALL of the user's subscription
 * rows first (the FK is NO ACTION, so the auth-user delete would otherwise fail)
 * then the throwaway user. Safe with null.
 */
export async function deleteIsolatedSubscription(
  fixture: IsolatedSubscription | null
): Promise<void> {
  if (!fixture) return;
  const admin = getAdminClient();
  if (admin) {
    await admin
      .from('subscriptions')
      .delete()
      .eq('template_user_id', fixture.user.id);
  }
  await deleteTestUser(fixture.user.id);
  console.log('✓ Isolated subscription torn down');
}

/**
 * A throwaway user plus one seeded payment (`payment_intents` + `payment_results`)
 * with a session — for realtime-dashboard specs that assert the PaymentHistory
 * list/counter updates live. Exposes `addResult()` to insert a SECOND payment
 * after the page is open (drives the realtime path).
 */
export interface IsolatedPayment {
  user: TestUser;
  session: InjectableSession;
  intentId: string;
  resultId: string;
  /** Insert another succeeded payment_results row for this user (live update). */
  addResult: () => Promise<void>;
}

/**
 * Seed a throwaway user with one succeeded payment. No provider involved — the
 * rows are inserted with the service-role key, so this needs NO creds. Tear down
 * with {@link deleteIsolatedPayment}.
 */
export async function seedIsolatedPayment(opts?: {
  prefix?: string;
}): Promise<IsolatedPayment> {
  const admin = requireAdminClient('seedIsolatedPayment');

  const stamp = Date.now().toString().slice(-8);
  const prefix = opts?.prefix ?? 'iso-pay';
  const created = await createKeyedUserWithSession(prefix, 'isop', stamp);
  if (!created) {
    throw new Error('seedIsolatedPayment: could not create the test user');
  }

  // Parent intent (payment_results.intent_id → payment_intents, ON DELETE CASCADE).
  const insertIntent = async () => {
    const { data, error } = await admin
      .from('payment_intents')
      .insert({
        template_user_id: created.user.id,
        amount: 1999,
        currency: 'usd',
        type: 'one_time',
        customer_email: created.user.email,
      })
      .select('id')
      .single();
    if (error || !data)
      throw new Error(`intent insert failed: ${error?.message}`);
    return data.id as string;
  };

  const insertResult = async (intentId: string) => {
    const { data, error } = await admin
      .from('payment_results')
      .insert({
        intent_id: intentId,
        provider: 'stripe',
        transaction_id: `iso_txn_${stamp}_${Math.floor(performance.now())}`,
        status: 'succeeded',
        charged_amount: 1999,
        charged_currency: 'usd',
        webhook_verified: true,
        verification_method: 'webhook',
      })
      .select('id')
      .single();
    if (error || !data)
      throw new Error(`result insert failed: ${error?.message}`);
    return data.id as string;
  };

  let intentId: string;
  let resultId: string;
  try {
    intentId = await insertIntent();
    resultId = await insertResult(intentId);
  } catch (e) {
    await deleteTestUser(created.user.id);
    throw new Error(`seedIsolatedPayment: ${(e as Error).message}`);
  }

  console.log(`✓ Isolated payment ${resultId} (user ${created.user.id})`);
  return {
    user: created.user,
    session: created.session,
    intentId,
    resultId,
    addResult: async () => {
      const id = await insertIntent();
      await insertResult(id);
    },
  };
}

/**
 * Tear down an isolated payment. Deletes the user's payment_intents (cascades to
 * payment_results) before the user. Safe with null.
 */
export async function deleteIsolatedPayment(
  fixture: IsolatedPayment | null
): Promise<void> {
  if (!fixture) return;
  const admin = getAdminClient();
  if (admin) {
    // payment_results cascades from payment_intents; delete intents by user.
    await admin
      .from('payment_intents')
      .delete()
      .eq('template_user_id', fixture.user.id);
  }
  await deleteTestUser(fixture.user.id);
  console.log('✓ Isolated payment torn down');
}

/**
 * Open a fresh browser context authenticated as the isolated payment's user,
 * landing on the payment hub Overview tab (`/payment`). Mirrors openSubscriptionsAs.
 */
export async function openPaymentHubAs(
  browser: Browser,
  session: InjectableSession
): Promise<OpenedParticipant> {
  const basePath = process.env.NEXT_PUBLIC_BASE_PATH || '';
  const opened = await openAuthedPage(browser, session);
  await opened.page.goto(`${basePath}/payment`, {
    waitUntil: 'domcontentloaded',
  });
  await dismissCookieBanner(opened.page);
  return opened;
}

/**
 * Open a fresh browser context authenticated as the isolated subscription's
 * user, landing on the payment hub's Subscriptions tab
 * (`/payment?tab=subscriptions`). Mirrors {@link openAsViewer}.
 */
export async function openSubscriptionsAs(
  browser: Browser,
  fixture: IsolatedSubscription
): Promise<OpenedParticipant> {
  const basePath = process.env.NEXT_PUBLIC_BASE_PATH || '';
  const opened = await openAuthedPage(browser, fixture.session);
  await opened.page.goto(`${basePath}/payment?tab=subscriptions`, {
    waitUntil: 'domcontentloaded',
  });
  await dismissCookieBanner(opened.page);
  return opened;
}

/**
 * Scroll a message thread to the bottom so virtual-scrolled messages
 * at the end of the list are rendered in the DOM.
 */
export async function scrollThreadToBottom(page: Page): Promise<void> {
  const thread = page.locator('[data-testid="message-thread"]');
  if (await thread.isVisible().catch(() => false)) {
    // Scroll multiple times — WebKit's rendering pipeline may not update
    // the virtualizer on a single scrollTo call. Each iteration scrolls
    // to the new scrollHeight (which may increase as items render).
    for (let i = 0; i < 3; i++) {
      await thread.evaluate((el) => el.scrollTo(0, el.scrollHeight));
      await page.waitForTimeout(500);
    }
  }
}

/**
 * Send one message while online so the peer public-key cache (and shared
 * secret) is warm before `setOffline(true)`. Required after #60 device-key
 * bootstrap — cacheConversationData alone is not always enough under CI load.
 * See offline-queue-sync.spec.ts and msg-iso offline-queue failures (#105).
 */
export async function warmupPeerKeyCacheForOfflineSend(
  page: Page
): Promise<void> {
  const sendButton = page.getByRole('button', { name: /send/i });
  const warmup = `Offline warmup ${Date.now()}`;
  await fillMessageInput(page, warmup);
  await sendButton.click();
  await scrollThreadToBottom(page);
  await expect(page.getByText(warmup)).toBeVisible({ timeout: 30000 });
}

/**
 * Navigate to a URL with retry logic for transient server failures.
 *
 * The static server (npx serve) can become temporarily unresponsive
 * under load, causing page.goto to timeout. This wrapper retries
 * with a shorter per-attempt timeout so tests don't burn their full
 * 60s budget on a single navigation.
 */
export async function gotoWithRetry(
  page: Page,
  url: string,
  options?: { maxRetries?: number; timeout?: number }
): Promise<void> {
  const maxRetries = options?.maxRetries ?? 2;
  const timeout = options?.timeout ?? 30000;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      await page.goto(url, { waitUntil: 'domcontentloaded', timeout });
      return;
    } catch (err) {
      if (attempt === maxRetries) throw err;
      console.warn(
        `gotoWithRetry: attempt ${attempt + 1} failed for ${url}, retrying...`
      );
      await page.waitForTimeout(2000);
    }
  }
}

/**
 * Reset encryption keys for a user after performSignIn().
 *
 * SignInForm.tsx calls hasKeys() which races with Supabase session
 * persistence — getSession() returns null, hasKeys() returns false,
 * and initializeKeys() creates a SECOND key row with a different salt.
 * This breaks ECDH because encrypt and decrypt use different key pairs.
 *
 * This helper:
 * 1. Deletes ALL encryption keys for the user via admin API
 * 2. Re-creates exactly ONE key via ensureEncryptionKeys
 * 3. Clears the user's private key from IndexedDB (post-batch-7c migration)
 *    so EncryptionKeyGate shows the ReAuthModal and deriveKeys() runs with
 *    the correct salt
 */
export async function resetEncryptionKeys(
  page: Page,
  email: string,
  _password: string
): Promise<void> {
  // Delete DUPLICATE keys created by SignInForm's hasKeys() race condition,
  // keeping only the ORIGINAL key (created by auth.setup.ts with the correct
  // salt). All 18 CI shards share the same Supabase DB — deleting+recreating
  // with a new random salt would break any other shard mid-encryption.
  const admin = getAdminClient();
  if (admin) {
    const user = await getUserByEmail(email);
    if (user) {
      // Keep only the OLDEST key (the one auth.setup.ts created)
      const { data: keys } = await admin
        .from('user_encryption_keys')
        .select('id, created_at')
        .eq('user_id', user.id)
        .eq('revoked', false)
        .order('created_at', { ascending: true });

      if (keys && keys.length > 1) {
        // Delete all but the oldest (auth.setup.ts) key
        const idsToDelete = keys.slice(1).map((k) => k.id);
        await admin.from('user_encryption_keys').delete().in('id', idsToDelete);
        console.log(
          `[resetEncryptionKeys] Deleted ${idsToDelete.length} duplicate keys for ${email}`
        );
      }
    }
  }

  // Clear stale cached keys from IndexedDB AND force a page reload
  // to destroy in-memory key state. Without the reload, the E2E
  // SIGNED_OUT suppression keeps wrong-salt keys in memory — the
  // EncryptionKeyGate sees them and skips the ReAuthModal, leaving the
  // user with keys that don't match the DB public key.
  await page.evaluate(async () => {
    await new Promise<void>((resolve) => {
      try {
        const open = indexedDB.open('MessagingDB');
        open.onsuccess = () => {
          const db = open.result;
          if (!db.objectStoreNames.contains('messaging_private_keys')) {
            db.close();
            resolve();
            return;
          }
          const tx = db.transaction('messaging_private_keys', 'readwrite');
          tx.objectStore('messaging_private_keys').clear();
          tx.oncomplete = () => {
            db.close();
            resolve();
          };
          tx.onerror = () => {
            db.close();
            resolve();
          };
        };
        open.onerror = () => resolve();
        open.onupgradeneeded = () => resolve(); // DB doesn't exist; nothing to clear
      } catch {
        resolve();
      }
    });
  });
  // Reload destroys the keyManagementService singleton + all in-memory
  // caches. On fresh load, restoreKeysFromCache finds nothing in IndexedDB
  // → EncryptionKeyGate shows ReAuthModal → correct salt from DB.
  await page.reload({ waitUntil: 'domcontentloaded' });
  console.log(`[resetEncryptionKeys] Reset keys for ${email}`);
}

/**
 * A payment-queue row to seed, as consumed by the PaymentQueuePanel UI. Mirrors
 * `PaymentQueueItem` (src/lib/offline-queue/types.ts) minus the auto-`id`.
 */
export interface SeedPaymentQueueItem {
  type: 'payment_intent' | 'subscription_update';
  data?: Record<string, unknown>;
  status?: 'pending' | 'processing' | 'failed' | 'completed';
  retries?: number;
  lastError?: string;
  userId?: string;
}

/**
 * Seed the offline PAYMENT queue directly in the browser's IndexedDB so tests
 * can exercise a POPULATED PaymentQueuePanel without a real payment attempt or
 * provider creds. The queue is a plain client-side Dexie store — DB
 * `PaymentQueueV2`, object store `queuedOperations`, key `++id` (see
 * src/lib/offline-queue/payment-adapter.ts) — so a readwrite `add()` per row is
 * all it takes. No server round-trip, no encryption.
 *
 * The app instantiates `paymentQueue` (creating the DB + store) on first load,
 * so call this AFTER the payment hub / demo page has mounted. The panel polls
 * `getQueue()` every 5s; reload or wait one interval after seeding to see it.
 *
 * @returns the number of rows written (0 if the store didn't exist yet).
 */
export async function seedPaymentQueue(
  page: Page,
  items: SeedPaymentQueueItem[]
): Promise<number> {
  return page.evaluate(async (rows) => {
    return new Promise<number>((resolve) => {
      try {
        const open = indexedDB.open('PaymentQueueV2');
        open.onsuccess = () => {
          const db = open.result;
          if (!db.objectStoreNames.contains('queuedOperations')) {
            // App hasn't created the store yet — nothing we can seed.
            db.close();
            resolve(0);
            return;
          }
          const tx = db.transaction('queuedOperations', 'readwrite');
          const store = tx.objectStore('queuedOperations');
          let written = 0;
          for (const r of rows) {
            // Dexie auto-assigns id (++id); omit it. createdAt/status/retries
            // default to a sensible pending row when not supplied.
            store.add({
              type: r.type,
              data: r.data ?? {},
              status: r.status ?? 'pending',
              retries: r.retries ?? 0,
              createdAt: Date.now(),
              ...(r.lastError ? { lastError: r.lastError } : {}),
              ...(r.userId ? { userId: r.userId } : {}),
            });
            written++;
          }
          tx.oncomplete = () => {
            db.close();
            resolve(written);
          };
          tx.onerror = () => {
            db.close();
            resolve(0);
          };
        };
        open.onerror = () => resolve(0);
        // If the DB doesn't exist yet, abort the upgrade so we don't create a
        // store-less DB the app then can't upgrade. Signals "not ready".
        open.onupgradeneeded = (ev) => {
          (ev.target as IDBOpenDBRequest).transaction?.abort();
          resolve(0);
        };
      } catch {
        resolve(0);
      }
    });
  }, items);
}

/**
 * Empty the offline payment queue in the browser's IndexedDB (teardown for
 * {@link seedPaymentQueue}). Safe if the store doesn't exist.
 */
export async function clearPaymentQueue(page: Page): Promise<void> {
  await page.evaluate(async () => {
    await new Promise<void>((resolve) => {
      try {
        const open = indexedDB.open('PaymentQueueV2');
        open.onsuccess = () => {
          const db = open.result;
          if (!db.objectStoreNames.contains('queuedOperations')) {
            db.close();
            resolve();
            return;
          }
          const tx = db.transaction('queuedOperations', 'readwrite');
          tx.objectStore('queuedOperations').clear();
          tx.oncomplete = () => {
            db.close();
            resolve();
          };
          tx.onerror = () => {
            db.close();
            resolve();
          };
        };
        open.onerror = () => resolve();
        open.onupgradeneeded = (ev) => {
          (ev.target as IDBOpenDBRequest).transaction?.abort();
          resolve();
        };
      } catch {
        resolve();
      }
    });
  });
}

/** A throwaway user with a live session and no encryption keys. */
export interface IsolatedAccount {
  user: TestUser;
  session: InjectableSession;
}

/**
 * Create a throwaway user and a session for it, for specs that write to the
 * user's own account (avatar, profile) and so must not share the primary
 * test user's storageState session: a sign-out anywhere in the suite is a
 * global sign-out for that user and revokes the shared session mid-run
 * (updateUser then answers 403 session_not_found). Inject with
 * {@link injectAuthSessionOnPage}; tear down with deleteTestUser.
 *
 * Throws if the admin client or sign-in is unavailable: a seed that cannot
 * run is a failed test, not a skip.
 */
export async function seedIsolatedAccount(
  prefix = 'iso-acct'
): Promise<IsolatedAccount> {
  const user = await createTestUser(
    generateTestEmail(prefix),
    DEFAULT_TEST_PASSWORD
  );
  if (!user) {
    throw new Error(
      'seedIsolatedAccount: could not create the user (admin client unavailable?)'
    );
  }
  const result = await obtainAuthSession(user.email, user.password);
  if (!result.ok) {
    await deleteTestUser(user.id);
    throw new Error(`seedIsolatedAccount: sign-in failed: ${result.error}`);
  }
  return {
    user,
    session: {
      access_token: result.session.access_token,
      refresh_token: result.session.refresh_token,
      expires_at: result.session.expires_at ?? 0,
      user: result.session.user,
    },
  };
}
