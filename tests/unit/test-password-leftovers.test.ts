/**
 * Leftovers from moving test passwords out of tracked files (#610):
 * the sign-up test must check the app's password rules with a password that
 * meets them, and no test file may create users with placeholder text.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';

const testsDir = resolve(__dirname, '..');

function tsFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) return tsFiles(full);
    return full.endsWith('.ts') ? [full] : [];
  });
}

describe('test password leftovers (#610)', () => {
  it('the sign-up test uses STRONG_TEST_PASSWORD for every password it sets', () => {
    const source = readFileSync(
      join(testsDir, 'integration/auth/sign-up-flow.test.ts'),
      'utf8'
    );
    expect(source).not.toMatch(/\bTEST_PASSWORD\b/);
    const assignments = source.match(/const testPassword = [A-Z_]+;/g) ?? [];
    expect(assignments.length).toBeGreaterThanOrEqual(5);
    for (const line of assignments) {
      expect(line).toBe('const testPassword = STRONG_TEST_PASSWORD;');
    }
  });

  it('no .ts file under tests/ holds the doc placeholder as a password', () => {
    const placeholder = 'test-password-from-your-' + 'env-file';
    const offenders = tsFiles(testsDir).filter((file) =>
      readFileSync(file, 'utf8').includes(placeholder)
    );
    expect(offenders).toEqual([]);
  });

  it.each(['application-rls', 'application-answers-rls'])(
    '%s creates its users with STRONG_TEST_PASSWORD',
    (name) => {
      const source = readFileSync(
        join(testsDir, `rls/${name}.test.ts`),
        'utf8'
      );
      expect(source).toMatch(/STRONG_TEST_PASSWORD/);
      expect(source).not.toMatch(/const PASSWORD = '/);
      expect(source).not.toMatch(/'Rls[^']*'/);
    }
  );
});
