/**
 * E2E Test: Sign-up Flow with Dynamic User Management
 * Feature: 027-signup-e2e-tests
 *
 * Tests the complete sign-up journey with proper cleanup:
 * - Successful sign-up with valid credentials
 * - Duplicate email handling
 * - Validation errors (weak password, invalid email)
 *
 * Uses test-user-factory for dynamic user creation and cleanup.
 * Email domain is derived from TEST_USER_PRIMARY_EMAIL.
 */

import { test, expect } from '@playwright/test';
import {
  createTestUser,
  deleteTestUserByEmail,
  isAdminClientAvailable,
  DEFAULT_TEST_PASSWORD,
  dismissCookieBanner,
  waitForHydration,
  waitForAuthenticatedState,
  injectAuthSessionOnPage,
} from '../utils/test-user-factory';
import {
  isSupabaseCaptchaEnforced,
  obtainAuthSession,
} from '../../fixtures/captcha-auth';
import { waitForCaptchaIfPresent } from '../utils/captcha-ui';

/**
 * Generate a test email for sign-up tests.
 * Derives domain from TEST_USER_PRIMARY_EMAIL to ensure valid emails.
 *
 * IMPORTANT: Requires TEST_USER_PRIMARY_EMAIL to be set.
 * Falls back to example.com which Supabase WILL REJECT.
 */
function generateSignUpEmail(prefix: string): string {
  const baseEmail = process.env.TEST_USER_PRIMARY_EMAIL || '';
  const timestamp = Date.now();
  const random = Math.random().toString(36).slice(2, 8);

  // Prefer a dedicated sink domain when configured (CI). Supabase mails a real
  // confirmation link for every signup, and in CI that link points at the
  // runner's own http://localhost:3000 — useless to anyone who receives it.
  // Sending it to a sink keeps it out of a human inbox.
  const sinkDomain = process.env.E2E_MAIL_SINK_DOMAIN;
  if (sinkDomain) {
    return `signup-${prefix}-${timestamp}-${random}@${sinkDomain}`;
  }

  // Derive domain from primary test user
  if (baseEmail.includes('@gmail.com')) {
    const baseUser = baseEmail.split('+')[0] || baseEmail.split('@')[0];
    return `${baseUser}+signup-${prefix}-${timestamp}-${random}@gmail.com`;
  }

  // Non-gmail domain
  if (baseEmail.includes('@')) {
    const domain = baseEmail.split('@')[1];
    return `signup-${prefix}-${timestamp}-${random}@${domain}`;
  }

  // Fallback - this WILL fail with Supabase
  console.error(
    '❌ TEST_USER_PRIMARY_EMAIL not configured - sign-up tests will fail'
  );
  return `signup-${prefix}-${timestamp}-${random}@example.com`;
}

// Check if email configuration is valid
function isEmailConfigValid(): boolean {
  const baseEmail = process.env.TEST_USER_PRIMARY_EMAIL || '';
  // A sink domain is enough on its own: sign-up addresses are built from it, and
  // a local stack never mails anyone, so the seeded @example.com users are fine.
  if (process.env.E2E_MAIL_SINK_DOMAIN) return true;
  return baseEmail.includes('@') && !baseEmail.includes('@example.com');
}

/**
 * The two UI sign-up tests below tag themselves `@local-supabase`. Supabase Bot
 * Protection (Turnstile) is on for the hosted project, and a test cannot get a
 * live token there. They run wherever E2E_LOCAL_SUPABASE is set (every e2e.yml
 * job and local-supabase.yml, both on a throwaway local database where captcha
 * is off) and are left out only against the hosted project (#302). Reaching
 * one against a captcha-enforcing project is a setup error, not a reason to
 * skip.
 */
async function requireOpenCaptchaStack(): Promise<void> {
  if (await isSupabaseCaptchaEnforced()) {
    throw new Error(
      'This test needs a Supabase project with Bot Protection off (the local stack); run it through the @local-supabase lane'
    );
  }
}

test.describe('Sign-up E2E Tests (Feature 027)', () => {
  const createdEmails: string[] = [];

  // Skip all tests if email configuration is invalid
  test.beforeEach(async ({}, testInfo) => {
    if (!isEmailConfigValid()) {
      testInfo.skip(
        true,
        'TEST_USER_PRIMARY_EMAIL not configured or using @example.com (blocked by Supabase)'
      );
    }
  });

  test.afterAll(async () => {
    // Clean up any test users created during tests
    for (const email of createdEmails) {
      await deleteTestUserByEmail(email);
    }
  });

  test('should complete sign-up with valid credentials @local-supabase', async ({
    page,
  }) => {
    // Production Turnstile does not solve on GitHub Actions IPs; anon signUp
    // without a token is rejected once Bot Protection is on (#302).
    await requireOpenCaptchaStack();

    // Generate email from TEST_USER_PRIMARY_EMAIL domain
    const testEmail = generateSignUpEmail('valid');
    createdEmails.push(testEmail);

    await page.goto('/sign-up');
    await waitForHydration(page);
    await dismissCookieBanner(page);

    // Page heading is "Create Account"
    await expect(
      page.getByRole('heading', { name: /sign up|create account/i })
    ).toBeVisible();

    // Fill sign-up form
    await page.getByLabel('Email').fill(testEmail);
    await page
      .getByLabel('Password', { exact: true })
      .fill(DEFAULT_TEST_PASSWORD);
    await page.getByLabel('Confirm Password').fill(DEFAULT_TEST_PASSWORD);

    // Submit form (wait for Turnstile when Bot Protection is on — #302)
    await waitForCaptchaIfPresent(page);
    await page.getByRole('button', { name: /sign up/i }).click();

    // Wait for either redirect or error
    await page.waitForTimeout(3000);

    const hasError = await page
      .locator('.alert-error')
      .isVisible()
      .catch(() => false);
    const redirected =
      page.url().includes('/verify-email') || page.url().includes('/profile');

    if (hasError) {
      const errorText = await page.locator('.alert-error').textContent();
      console.log('Sign-up error:', errorText);
      throw new Error(`Sign-up error: ${errorText}`);
    }

    if (!redirected) {
      // If still on sign-up page without error, wait a bit more
      await page.waitForURL(/\/(verify-email|profile)/, { timeout: 30000 });
    }

    const url = page.url();
    expect(url).toMatch(/\/(verify-email|profile)/);
    console.log('Sign-up successful - redirected to:', url);
  });

  test('should show error when signing up with existing email @local-supabase', async ({
    page,
  }) => {
    await requireOpenCaptchaStack();

    // This test seeds its own user, so it needs the admin client.
    expect(
      isAdminClientAvailable(),
      'SUPABASE_SERVICE_ROLE_KEY not configured'
    ).toBe(true);

    // Create a user first
    const existingEmail = generateSignUpEmail('existing');
    const user = await createTestUser(existingEmail, DEFAULT_TEST_PASSWORD);
    expect(user, 'Could not create test user').toBeTruthy();

    createdEmails.push(existingEmail);

    await page.goto('/sign-up');
    await waitForHydration(page);
    await dismissCookieBanner(page);

    // Try to sign up with the same email
    await page.getByLabel('Email').fill(existingEmail);
    await page
      .getByLabel('Password', { exact: true })
      .fill(DEFAULT_TEST_PASSWORD);
    await page.getByLabel('Confirm Password').fill(DEFAULT_TEST_PASSWORD);

    await waitForCaptchaIfPresent(page);
    await page.getByRole('button', { name: /sign up/i }).click();

    // Wait for form to process
    await page.waitForTimeout(2000);

    // Check multiple outcomes - different Supabase configurations may behave differently:
    // 1. Error message visible
    // 2. Redirected to verify-email (Supabase may allow duplicate signup attempts)
    // 3. Redirected to profile (if auto-confirmed)
    const hasError = await page
      .locator('.alert-error')
      .isVisible({ timeout: 5000 })
      .catch(() => false);

    const redirected =
      page.url().includes('/verify-email') ||
      page.url().includes('/profile') ||
      page.url().includes('/sign-in');

    // Either we see an error OR the app handled the duplicate email somehow
    expect(hasError || redirected).toBe(true);

    if (hasError) {
      const errorText = await page.locator('.alert-error').textContent();
      console.log('Duplicate email error:', errorText);
    } else {
      console.log('Duplicate email redirected to:', page.url());
    }
  });

  test('should show validation error for weak password', async ({ page }) => {
    await page.goto('/sign-up');
    await waitForHydration(page);
    await dismissCookieBanner(page);

    const testEmail = generateSignUpEmail('weak');
    createdEmails.push(testEmail);

    // Fill with weak password
    await page.getByLabel('Email').fill(testEmail);
    await page.getByLabel('Password', { exact: true }).fill('weak');
    await page.getByLabel('Confirm Password').fill('weak');

    await page.getByRole('button', { name: /sign up/i }).click();

    // Should see password validation error
    await expect(
      page.getByText(
        /password must be at least|password is too weak|minimum.*characters/i
      )
    ).toBeVisible({ timeout: 5000 });

    console.log('Weak password validation shown correctly');
  });

  test('should show validation error for invalid email format', async ({
    page,
  }) => {
    await page.goto('/sign-up');
    await waitForHydration(page);
    await dismissCookieBanner(page);

    // Use email with a single-char TLD — passes HTML5 validation but fails
    // the app's TLD check (VALID_TLD_PATTERN requires 2+ alpha chars)
    await page.getByLabel('Email').fill('test@example.x');
    await page
      .getByLabel('Password', { exact: true })
      .fill(DEFAULT_TEST_PASSWORD);
    await page.getByLabel('Confirm Password').fill(DEFAULT_TEST_PASSWORD);

    await page.getByRole('button', { name: /sign up/i }).click();

    // Should see TLD validation error: "Invalid or missing top-level domain (TLD)"
    await expect(
      page.getByText(/invalid|missing.*TLD|top-level domain/i)
    ).toBeVisible({
      timeout: 5000,
    });

    console.log('Invalid email validation shown correctly');
  });

  test('should show error for password mismatch', async ({ page }) => {
    await page.goto('/sign-up');
    await waitForHydration(page);
    await dismissCookieBanner(page);

    const testEmail = generateSignUpEmail('mismatch');

    await page.getByLabel('Email').fill(testEmail);
    await page
      .getByLabel('Password', { exact: true })
      .fill(DEFAULT_TEST_PASSWORD);
    await page.getByLabel('Confirm Password').fill('DifferentPassword123!');

    await page.getByRole('button', { name: /sign up/i }).click();

    // Should see password mismatch error
    await expect(
      page.getByText(/passwords do not match|passwords must match/i)
    ).toBeVisible({
      timeout: 5000,
    });

    console.log('Password mismatch validation shown correctly');
  });

  test('should navigate to sign-in from sign-up page', async ({ page }) => {
    await page.goto('/sign-up');
    await waitForHydration(page);
    await dismissCookieBanner(page);

    // Click the inline sign-in link (not the header chrome pill)
    await page
      .getByRole('main')
      .getByRole('link', { name: 'Sign In', exact: true })
      .click();

    // Verify navigated to sign-in (allow trailing slash)
    await expect(page).toHaveURL(/\/sign-in\/?$/);

    console.log('Navigation to sign-in works correctly');
  });

  test('should hide OAuth buttons until providers are configured', async ({
    page,
  }) => {
    await page.goto('/sign-up');
    await waitForHydration(page);
    await dismissCookieBanner(page);

    // OAuth buttons are intentionally hidden until Google/GitHub providers are
    // configured in Supabase. This keeps demo users away from dead sign-up paths.
    const oauthButtons = page
      .locator('button')
      .filter({ hasText: /github|google|continue with/i });
    const count = await oauthButtons.count();

    expect(count).toBe(0);
    console.log('OAuth sign-up buttons are hidden until providers are enabled');
  });
});

test.describe('Sign-up with Admin Confirmation', () => {
  test('should create user, auto-confirm, and sign-in', async ({ page }) => {
    // Skip if admin client not available
    if (!isAdminClientAvailable()) {
      test.skip(true, 'SUPABASE_SERVICE_ROLE_KEY not configured');
      return;
    }

    // Create user via admin API (email auto-confirmed)
    const testEmail = generateSignUpEmail('admin');
    const user = await createTestUser(testEmail, DEFAULT_TEST_PASSWORD, {
      createProfile: true,
    });

    if (!user) {
      test.skip(true, 'Could not create test user');
      return;
    }

    try {
      // UI password grant is blocked by captcha in CI — inject an admin
      // magic-link session instead (#302). Still proves create → auth hydrate.
      const obtained = await obtainAuthSession(
        testEmail,
        DEFAULT_TEST_PASSWORD
      );
      if (!obtained.ok) {
        throw new Error(`Could not obtain session: ${obtained.error}`);
      }

      await injectAuthSessionOnPage(page, {
        access_token: obtained.session.access_token,
        refresh_token: obtained.session.refresh_token,
        expires_at: obtained.session.expires_at ?? 0,
        user: obtained.session.user,
      });

      await waitForAuthenticatedState(page);
      console.log('Admin-created user signed in successfully');
    } finally {
      // Clean up
      await deleteTestUserByEmail(testEmail);
    }
  });
});
