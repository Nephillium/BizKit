/**
 * Password minimum for register and any change or reset flow.
 * Keep this in step with lib/passwordPolicy.ts. EAS uploads only this
 * package, and it is CommonJS, so this file must not import the repo-root lib/.
 * Login does not use this check. The server still verifies the stored password.
 */
export const MIN_PASSWORD_LENGTH = 10;

export const PASSWORD_TOO_SHORT_MESSAGE =
  `Password must be at least ${MIN_PASSWORD_LENGTH} characters.`;

/** Message for register and any change or reset flow. Null when the password is long enough. */
export function newPasswordLengthError(password: string): string | null {
  if (password.length < MIN_PASSWORD_LENGTH) return PASSWORD_TOO_SHORT_MESSAGE;
  return null;
}
