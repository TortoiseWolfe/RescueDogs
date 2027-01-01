/**
 * The row-level security (RLS) fixture creates throwaway users, so none of them
 * may depend on a lane's secret or carry a password written into the file
 * (#608). Each one uses the per-run random STRONG_TEST_PASSWORD.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

describe('RLS test-users fixture passwords (#608)', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.stubEnv('TEST_USER_TERTIARY_PASSWORD', '');
    vi.stubEnv('TEST_USER_PRIMARY_PASSWORD', '');
  });

  it('gives every preset user the strong per-run password when no lane password is set', async () => {
    const { TEST_USERS } = await import('../fixtures/test-users');
    const { STRONG_TEST_PASSWORD } = await import('../helpers/test-password');

    for (const user of Object.values(TEST_USERS)) {
      expect(user.password).not.toBe('');
      expect(user.password).toBe(STRONG_TEST_PASSWORD);
    }
  });

  it('keeps no password literal or empty fallback in the fixture file', () => {
    const source = readFileSync(
      resolve(__dirname, '../fixtures/test-users.ts'),
      'utf8'
    );
    expect(source).not.toMatch(/\?\?\s*''/);
    expect(source).not.toMatch(/password:\s*'/);
  });
});
