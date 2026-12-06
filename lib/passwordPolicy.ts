/**
 * Minimum length for a newly chosen password.
 * Register, demo seed, and super-user setup all use this value.
 * The Expo app repeats it in mobile/src/lib/passwordPolicy.ts. EAS uploads
 * only that package, and that package is CommonJS, so the app cannot import
 * this file. tests/password-policy.ts fails if the two copies differ.
 * Login does not use this check.
 */
export const MIN_PASSWORD_LENGTH = 10;

export const PASSWORD_TOO_SHORT_MESSAGE =
  `Password must be at least ${MIN_PASSWORD_LENGTH} characters.`;

/** True when a new password would be rejected by the register API. */
export function passwordIsTooShort(password: string): boolean {
  return password.length < MIN_PASSWORD_LENGTH;
}
