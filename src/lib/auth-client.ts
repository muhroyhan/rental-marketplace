import { createAuthClient } from "better-auth/react";

/**
 * No `baseURL` passed — Better Auth's client falls back to the relative `/api/auth`,
 * which resolves against the current origin in the browser. Avoids needing a
 * `NEXT_PUBLIC_*` env var duplicating `BETTER_AUTH_URL` just for this.
 */
export const authClient = createAuthClient();

export const { signIn, signUp, signOut, useSession } = authClient;
