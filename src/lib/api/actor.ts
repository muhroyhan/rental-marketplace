import "server-only";
import { auth } from "@/lib/auth";
import { db } from "@/db/client";
import { hasActiveBan } from "@/modules/identity/queries";
import { UnauthorizedError } from "@/lib/errors";

/**
 * Who is calling `/api/v1` (review R1.2).
 *
 * ## One function, deliberately
 *
 * Every route resolves its caller through here and nowhere else. The mechanism behind it is
 * expected to change — `bearer` reuses the Better Auth session, which is right while the only
 * client is our own mobile app, and becomes wrong the moment a third party needs a long-lived
 * scoped credential (R1.2). When that day comes this function changes and no route does.
 *
 * ## Why the session, not a JWT
 *
 * The token IS the `session` row. Revocation is therefore already built: `banUser` deletes the
 * user's sessions, and expiry is `session.expiresAt`. A stateless JWT would have bypassed the
 * ban gate added in Q3.3 — validating it locally never consults the database, and adding the
 * lookup back reinstates the round-trip that was the whole argument for JWT.
 *
 * ## The ban check is the same one `requireSession` runs
 *
 * Not a re-derived copy: the identical `hasActiveBan` query, so a banned user is refused on
 * both surfaces or neither. `requireSession` reads headers from `next/headers`; here they come
 * off the `Request`, which is the only difference.
 */
export type ApiActor = {
  userId: string;
  role: "user" | "admin";
  /** Present so audit/rate-limit keys can name the credential without re-reading the session. */
  sessionId: string;
};

export async function resolveApiActor(req: Request): Promise<ApiActor> {
  /**
   * `auth.api.getSession` is what turns the bearer header into a session — the `bearer` plugin
   * registered in `lib/auth.ts` rewrites `Authorization: Bearer <token>` into the cookie the
   * session lookup expects. An expired or unknown token simply yields `null` here; there is no
   * separate "expired" branch to get wrong.
   */
  const session = await auth.api.getSession({ headers: req.headers });
  if (!session) throw new UnauthorizedError("Token tidak valid atau sudah kedaluwarsa");

  if (await hasActiveBan(db, session.user.id)) {
    throw new UnauthorizedError("Akun ini diblokir");
  }

  return {
    userId: session.user.id,
    role: session.user.role === "admin" ? "admin" : "user",
    sessionId: session.session.id,
  };
}

/**
 * For endpoints that serve signed-out callers too (the public catalogue).
 *
 * Returns `null` rather than throwing when there is no token — but a token that IS present and
 * belongs to a banned user still throws. Silently downgrading a banned caller to "anonymous"
 * would hand them the endpoint they were just refused.
 */
export async function resolveOptionalApiActor(req: Request): Promise<ApiActor | null> {
  if (!req.headers.get("authorization")) return null;
  return resolveApiActor(req);
}
