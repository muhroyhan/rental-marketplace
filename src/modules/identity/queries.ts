import { and, desc, eq, inArray, isNull } from "drizzle-orm";
import type { Executor } from "@/db/executor";
import {
  user,
  userAddress,
  userBankInfo,
  userBan,
  kycRequest,
  identification,
  identificationDocument,
} from "@/db/schema/identity";

/** Read-only queries feeding the UI (mirrors `notification/queries.ts`'s pattern). */

export async function listUserAddresses(executor: Executor, userId: string) {
  return executor
    .select()
    .from(userAddress)
    .where(eq(userAddress.userId, userId))
    .orderBy(desc(userAddress.isDefault), desc(userAddress.createdAt));
}

/**
 * A user's saved payout destinations (audit U1.1).
 *
 * Scoped by `userId` in the query itself, exactly like `listUserAddresses` — the caller
 * passes the session's own id and there is no code path that returns somebody else's
 * accounts to filter out later.
 */
export async function listUserBankInfo(executor: Executor, userId: string) {
  return executor
    .select()
    .from(userBankInfo)
    .where(eq(userBankInfo.userId, userId))
    .orderBy(desc(userBankInfo.createdAt));
}

/** Profile + latest KYC status, for `/account`. */
export async function getUserProfile(executor: Executor, userId: string) {
  const profile = await executor.query.user.findFirst({ where: eq(user.id, userId) });
  if (!profile) return null;

  const latestKyc = await executor.query.kycRequest.findFirst({
    where: eq(kycRequest.userId, userId),
    orderBy: (t, { desc }) => desc(t.createdAt),
  });

  return { ...profile, latestKycStatus: latestKyc?.status ?? null };
}

// ---------------------------------------------------------------------------
// Admin-facing reads (§ minimal admin CMS) — unlike everything above, these are not
// scoped to "the current user"; an admin needs to see across all users.
// ---------------------------------------------------------------------------

export type PendingKycRequest = {
  id: string;
  userId: string;
  userName: string;
  userEmail: string;
  identificationType: "ktp" | "passport";
  identificationNumber: string;
  documentUrls: string[];
  createdAt: Date;
};

/** Queue for `(admin)/kyc` — `pending`/`in_review` only, oldest first (FIFO review). */
export async function listPendingKycRequests(executor: Executor): Promise<PendingKycRequest[]> {
  const rows = await executor
    .select({
      id: kycRequest.id,
      userId: kycRequest.userId,
      userName: user.name,
      userEmail: user.email,
      identificationId: kycRequest.identificationId,
      identificationType: identification.type,
      identificationNumber: identification.number,
      createdAt: kycRequest.createdAt,
    })
    .from(kycRequest)
    .innerJoin(user, eq(kycRequest.userId, user.id))
    .innerJoin(identification, eq(kycRequest.identificationId, identification.id))
    .where(inArray(kycRequest.status, ["pending", "in_review"]))
    .orderBy(kycRequest.createdAt);

  if (rows.length === 0) return [];

  const docs = await executor
    .select({ identificationId: identificationDocument.identificationId, fileUrl: identificationDocument.fileUrl })
    .from(identificationDocument)
    .where(inArray(identificationDocument.identificationId, rows.map((row) => row.identificationId)));
  const docsByIdentification = new Map<string, string[]>();
  for (const doc of docs) {
    const list = docsByIdentification.get(doc.identificationId) ?? [];
    list.push(doc.fileUrl);
    docsByIdentification.set(doc.identificationId, list);
  }

  return rows.map((row) => ({
    id: row.id,
    userId: row.userId,
    userName: row.userName,
    userEmail: row.userEmail,
    identificationType: row.identificationType,
    identificationNumber: row.identificationNumber,
    documentUrls: docsByIdentification.get(row.identificationId) ?? [],
    createdAt: row.createdAt,
  }));
}

export type AdminUserSummary = { id: string; name: string; email: string; role: "user" | "admin"; isFullyVerified: boolean };

/**
 * Is this user currently banned (review Q3.3)?
 *
 * `user_ban` was write-only until now: `banUser` inserted rows nobody ever read, so a banned
 * user kept full access. `requireSession` is the one gate every Server Action passes through,
 * and this is what it asks. A ban with `lifted_at` set is history, not a live restriction.
 */
export async function hasActiveBan(executor: Executor, userId: string): Promise<boolean> {
  const [row] = await executor
    .select({ id: userBan.id })
    .from(userBan)
    .where(and(eq(userBan.userId, userId), isNull(userBan.liftedAt)))
    .limit(1);
  return row !== undefined;
}

/** Lookup for `(admin)/users`' ban form — admin types an email, not a raw id. */
export async function findUserByEmail(executor: Executor, email: string): Promise<AdminUserSummary | null> {
  const [row] = await executor
    .select({ id: user.id, name: user.name, email: user.email, role: user.role, isFullyVerified: user.isFullyVerified })
    .from(user)
    .where(eq(user.email, email));
  return row ?? null;
}
