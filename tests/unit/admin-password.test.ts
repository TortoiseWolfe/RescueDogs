/**
 * The admin sign-in tests must name SEED_ADMIN_PASSWORD when it is missing,
 * and the seed script must demand it and reset it on a re-seed (#609).
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { requireAdminPassword } from '../helpers/admin-password';

const read = (relative: string) =>
  readFileSync(resolve(__dirname, '../..', relative), 'utf8');

describe('requireAdminPassword (#609)', () => {
  it('throws a message naming SEED_ADMIN_PASSWORD when it is unset', () => {
    expect(() => requireAdminPassword({})).toThrow(/SEED_ADMIN_PASSWORD/);
  });

  it('throws when it is empty', () => {
    expect(() => requireAdminPassword({ SEED_ADMIN_PASSWORD: '' })).toThrow(
      /SEED_ADMIN_PASSWORD/
    );
  });

  it('returns the value when it is set', () => {
    expect(requireAdminPassword({ SEED_ADMIN_PASSWORD: 'x-y-z' })).toBe(
      'x-y-z'
    );
  });
});

describe('admin password wiring (#609)', () => {
  const adminSpecs = [
    'tests/contract/admin/admin-access.contract.test.ts',
    'tests/e2e/admin/admin-dashboard.spec.ts',
    'tests/e2e/admin/admin-user-pagination.spec.ts',
    'tests/e2e/admin/admin-conversation-list.spec.ts',
  ];

  it.each(adminSpecs)('%s has no empty fallback', (file) => {
    const source = read(file);
    expect(source).not.toMatch(/SEED_ADMIN_PASSWORD\s*\?\?\s*''/);
    expect(source).toMatch(/requireAdminPassword\(\)/);
  });

  it('the seed script requires SEED_ADMIN_PASSWORD with the other three', () => {
    const source = read('scripts/seed-test-users.ts');
    expect(source).toMatch(/process\.env\.SEED_ADMIN_PASSWORD;/);
    expect(source).toMatch(/!ADMIN_PASSWORD/);
    expect(source).not.toMatch(/SEED_ADMIN_PASSWORD\s*\?\?/);
  });

  it('the seed script resets the password of an admin that already exists', () => {
    const source = read('scripts/seed-test-users.ts');
    expect(source).toMatch(
      /updateUserById\(existingAdmin\.id, \{\s*password: ADMIN_PASSWORD,/
    );
  });

  it.each(['.env.example', '.env.local-supabase'])(
    '%s lists SEED_ADMIN_PASSWORD',
    (file) => {
      expect(read(file)).toMatch(/^#?\s*SEED_ADMIN_PASSWORD=/m);
    }
  );
});
