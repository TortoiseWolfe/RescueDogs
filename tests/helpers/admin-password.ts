/**
 * The seeded admin's password, for the tests that sign in as that admin.
 *
 * It comes only from SEED_ADMIN_PASSWORD. There is no fallback: an empty
 * password would make the sign-in fail with a message that never names the
 * missing setting (#609).
 */
export function requireAdminPassword(
  env: Record<string, string | undefined> = process.env
): string {
  const value = env.SEED_ADMIN_PASSWORD;
  if (!value) {
    throw new Error(
      'SEED_ADMIN_PASSWORD is not set: add it to .env (see .env.example)'
    );
  }
  return value;
}
