import { headers } from "next/headers";
import { auth } from "@/lib/auth";
import { db } from "@/db/client";
import { listStoresForOwner } from "@/modules/catalog/queries";
import { hasActiveBan } from "@/modules/identity/queries";
import { UnauthorizedError } from "@/lib/errors";

/**
 * The one place every Server Action reads the session from, instead of calling
 * `auth.api.getSession` inline everywhere. Every service function already checks
 * ownership internally (e.g. `assertVendorOwnsOrderLine`) — this layer's job is only
 * authentication (is there a session) and coarse role/capability gating, not business rules.
 */
export async function getSession() {
  return auth.api.getSession({ headers: await headers() });
}

/**
 * Authenticated AND not banned (review Q3.3).
 *
 * The ban check lives here rather than in `getSession` on purpose: `getSession` is what public
 * pages use to decide whether to show a "add to cart" affordance, and a banned user browsing
 * the catalogue signed-out-ish is harmless. Every action that DOES something goes through this
 * function, so this is the narrowest place that still covers all of them.
 *
 * `banUser` also deletes the user's session rows, so in practice this second line of defence
 * only fires for a request already in flight when the ban landed — which is exactly the case
 * deleting rows cannot catch.
 */
export async function requireSession() {
  const session = await getSession();
  if (!session) throw new UnauthorizedError("Sign in required");
  if (await hasActiveBan(db, session.user.id)) {
    throw new UnauthorizedError("Akun ini diblokir");
  }
  return session;
}

export async function requireRole(role: "admin") {
  const session = await requireSession();
  if (session.user.role !== role) throw new UnauthorizedError(`Requires role ${role}`);
  return session;
}

/**
 * "Vendor" is not a role — it's the capability a user gets by owning a `store` row
 * (docs/decisions/docs-decisions-migrasi-model-vendor-kapabilitas.md). This replaces
 * `requireRole("vendor")` at every call site that previously gated on the role column.
 */
export async function requireStoreOwnership() {
  const session = await requireSession();
  const stores = await listStoresForOwner(db, session.user.id);
  if (stores.length === 0) throw new UnauthorizedError("Store ownership required");
  return session;
}
