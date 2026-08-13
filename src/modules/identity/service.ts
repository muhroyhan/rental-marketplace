import { eq, and, isNull, ne, sql } from "drizzle-orm";
import type { db as Db } from "@/db/client";
import type { Tx } from "@/db/executor";
import { NotFoundError, ConflictError } from "@/lib/errors";
import { addMinutes } from "@/lib/time";
import { recordAuditLog } from "@/modules/admin/service";
import {
  user,
  session,
  emailVerification,
  phoneVerification,
  identification,
  identificationDocument,
  kycRequest,
  userBan,
  userAddress,
  userBankInfo,
} from "./schema";
import { generateOtpCode, generateVerificationToken, isEligibleForFullyVerified } from "./policy";
import { sqlStateOf, SQLSTATE } from "@/modules/availability/policy";

type Database = typeof Db;

export async function signUp(
  db: Database,
  input: { name: string; email: string; phone?: string },
) {
  const existing = await db.query.user.findFirst({ where: eq(user.email, input.email) });
  if (existing) throw new ConflictError(`Email already registered: ${input.email}`);

  const [created] = await db
    .insert(user)
    .values({ name: input.name, email: input.email, phone: input.phone })
    .returning();
  return created;
}

export async function requestEmailVerification(db: Database, userId: string) {
  const token = generateVerificationToken();
  const [row] = await db
    .insert(emailVerification)
    .values({ userId, token, expiresAt: addMinutes(new Date(), 30) })
    .returning();
  return row;
}

export async function verifyEmail(db: Database, token: string) {
  const row = await db.query.emailVerification.findFirst({
    where: and(eq(emailVerification.token, token), isNull(emailVerification.consumedAt)),
  });
  if (!row) throw new NotFoundError("emailVerification", token);
  if (row.expiresAt < new Date()) throw new ConflictError("Email verification token expired");

  await db.update(emailVerification).set({ consumedAt: new Date() }).where(eq(emailVerification.id, row.id));
  await db.update(user).set({ emailVerified: true }).where(eq(user.id, row.userId));
  await refreshFullyVerified(db, row.userId);
}

export async function requestPhoneOtp(db: Database, userId: string, phone: string) {
  const otpCode = generateOtpCode();
  const [row] = await db
    .insert(phoneVerification)
    .values({ userId, phone, otpCode, expiresAt: addMinutes(new Date(), 10) })
    .returning();
  return row;
}

export async function verifyPhoneOtp(db: Database, userId: string, otpCode: string) {
  const row = await db.query.phoneVerification.findFirst({
    where: and(
      eq(phoneVerification.userId, userId),
      eq(phoneVerification.otpCode, otpCode),
      isNull(phoneVerification.consumedAt),
    ),
  });
  if (!row) throw new NotFoundError("phoneVerification", otpCode);
  if (row.expiresAt < new Date()) throw new ConflictError("Phone OTP expired");

  await db.update(phoneVerification).set({ consumedAt: new Date() }).where(eq(phoneVerification.id, row.id));
  await db.update(user).set({ phoneVerified: true, phone: row.phone }).where(eq(user.id, userId));
  await refreshFullyVerified(db, userId);
}

export async function submitIdentification(
  db: Database,
  userId: string,
  input: { type: "ktp" | "passport"; number: string; fullName: string; documentUrl: string },
) {
  const [ident] = await db
    .insert(identification)
    .values({ userId, type: input.type, number: input.number, fullName: input.fullName })
    .returning();

  await db.insert(identificationDocument).values({ identificationId: ident.id, fileUrl: input.documentUrl });

  const [kyc] = await db
    .insert(kycRequest)
    .values({ userId, identificationId: ident.id, status: "pending" })
    .returning();

  return { identification: ident, kycRequest: kyc };
}

/** Default identity verifier is a manual admin review — no real eKYC vendor integration (§ anonymization rules). */
export async function adminReviewKyc(
  db: Database,
  kycRequestId: string,
  adminId: string,
  decision: { approve: boolean; note?: string },
) {
  const row = await db.query.kycRequest.findFirst({ where: eq(kycRequest.id, kycRequestId) });
  if (!row) throw new NotFoundError("kycRequest", kycRequestId);

  const status = decision.approve ? "verified" : "rejected";
  await db
    .update(kycRequest)
    .set({ status, reviewedByAdminId: adminId, reviewNote: decision.note, updatedAt: new Date() })
    .where(eq(kycRequest.id, kycRequestId));

  await refreshFullyVerified(db, row.userId);
  await recordAuditLog(db, {
    actorId: adminId,
    action: decision.approve ? "kyc.approve" : "kyc.reject",
    targetType: "kycRequest",
    targetId: kycRequestId,
    metadata: decision.note ? { note: decision.note } : undefined,
  });
  return status;
}

async function refreshFullyVerified(db: Database, userId: string) {
  const u = await db.query.user.findFirst({ where: eq(user.id, userId) });
  if (!u) return;

  const latestKyc = await db.query.kycRequest.findFirst({
    where: eq(kycRequest.userId, userId),
    orderBy: (t, { desc }) => desc(t.createdAt),
  });

  const eligible = isEligibleForFullyVerified({
    emailVerified: u.emailVerified,
    phoneVerified: u.phoneVerified,
    kycStatus: latestKyc?.status ?? null,
  });

  if (eligible !== u.isFullyVerified) {
    await db.update(user).set({ isFullyVerified: eligible }).where(eq(user.id, userId));
  }
}

/**
 * The platform must never be left without a reachable admin (review Q3.2).
 *
 * The check and the write share one transaction, and the lock is taken over EVERY admin row
 * rather than only the survivors. Two concurrent bans aimed at two different admins would
 * otherwise lock disjoint rows, each see the other as a survivor, and both commit — the
 * check-then-write race that a bare `count(*) > 0` guard cannot close. `ORDER BY id` fixes the
 * acquisition order so the pair blocks instead of deadlocking.
 *
 * The survivor set is admins minus the target minus anyone already banned: what makes an admin
 * unreachable is an active ban, not their `role` column, which a ban deliberately leaves
 * intact. Re-reading it AFTER the lock is what makes the second transaction see the first
 * one's ban — under READ COMMITTED each statement takes a fresh snapshot.
 *
 * Exported because a future `setUserRole` (Q3.1) needs exactly this guard before a demotion;
 * `ban` is simply the only path that exists today.
 */
export async function assertNotLastAdmin(tx: Tx, targetUserId: string): Promise<void> {
  const [target] = await tx.select({ role: user.role }).from(user).where(eq(user.id, targetUserId));
  if (!target) throw new NotFoundError("user", targetUserId);
  if (target.role !== "admin") return;

  await tx.execute(sql`SELECT id FROM "user" WHERE role = 'admin' ORDER BY id FOR UPDATE`);

  const survivors = await tx
    .select({ id: user.id })
    .from(user)
    .leftJoin(userBan, and(eq(userBan.userId, user.id), isNull(userBan.liftedAt)))
    .where(and(eq(user.role, "admin"), ne(user.id, targetUserId), isNull(userBan.id)));

  if (survivors.length === 0) {
    throw new ConflictError(
      "Tidak bisa mem-ban admin terakhir — platform akan kehilangan seluruh akses admin",
    );
  }
}

/**
 * Promote or demote (review Q3.1).
 *
 * There was no code path at all for this: `user.role` was only ever READ (`requireRole`), so
 * the only way to make an admin was a bare `UPDATE` in psql — which left no `audit_log` row,
 * no last-admin check, and nothing to review afterwards. Probed: the UPDATE succeeded and the
 * audit table stayed empty.
 *
 * The UPDATE is guarded on the role we believe we are changing FROM, so two admins acting on
 * the same user at once cannot both think they made the change; the loser gets a
 * `ConflictError` rather than silently overwriting. Demotion additionally runs
 * `assertNotLastAdmin` (Q3.2) inside this same transaction, reusing the row-locking guard the
 * ban path already relies on.
 */
export async function setUserRole(
  db: Database,
  input: { targetUserId: string; adminId: string; role: "user" | "admin" },
) {
  return db.transaction(async (tx) => {
    const [target] = await tx
      .select({ id: user.id, role: user.role })
      .from(user)
      .where(eq(user.id, input.targetUserId));
    if (!target) throw new NotFoundError("user", input.targetUserId);

    if (target.role === input.role) {
      throw new ConflictError(`Pengguna ini sudah berperan '${input.role}'`);
    }

    // Losing an admin is the dangerous direction — check before the write, same transaction.
    if (target.role === "admin" && input.role === "user") {
      await assertNotLastAdmin(tx, input.targetUserId);
    }

    const changed = await tx
      .update(user)
      .set({ role: input.role, updatedAt: new Date() })
      .where(and(eq(user.id, input.targetUserId), eq(user.role, target.role)))
      .returning({ id: user.id, role: user.role });
    if (changed.length === 0) {
      throw new ConflictError("Peran pengguna ini baru saja diubah pihak lain — muat ulang dan coba lagi");
    }

    await recordAuditLog(tx, {
      actorId: input.adminId,
      action: "user.role_change",
      targetType: "user",
      targetId: input.targetUserId,
      metadata: { fromRole: target.role, toRole: input.role },
    });

    return changed[0];
  });
}

export async function banUser(db: Database, userId: string, adminId: string, reason: string) {
  /**
   * One transaction for the guard, the ban, the session sweep and the audit row (Q3.4). The
   * audit write used to be a second statement on the pool, so a crash between them produced a
   * ban with no accountability trail — the one record that must never be the optional half.
   */
  return db.transaction(async (tx) => {
    await assertNotLastAdmin(tx, userId);

    const [row] = await tx
      .insert(userBan)
      .values({ userId, reason, bannedByAdminId: adminId })
      .returning();

    /**
     * A ban that leaves the victim's session alive bans nobody (Q3.3). `requireSession` now
     * refuses them on the next request regardless, but dropping the rows revokes access at the
     * source instead of relying solely on the gate.
     */
    await tx.delete(session).where(eq(session.userId, userId));

    await recordAuditLog(tx, {
      actorId: adminId,
      action: "user.ban",
      targetType: "user",
      targetId: userId,
      metadata: { reason },
    });
    return row;
  });
}

/**
 * Reverses `banUser` — sets `liftedAt` on the active ban row rather than deleting it, so the
 * ban's own audit trail (who banned, why, when) survives the reversal.
 *
 * No session work is needed here, unlike `banUser`'s explicit session sweep: a ban has
 * sessions to revoke, but a lifted ban has none to restore — the user simply signs in again,
 * and `requireSession`'s `hasActiveBan` check (the only gate that read this row) passes as
 * soon as `liftedAt` is set.
 */
export async function unbanUser(db: Database, userId: string, adminId: string) {
  return db.transaction(async (tx) => {
    const [row] = await tx
      .update(userBan)
      .set({ liftedAt: new Date() })
      .where(and(eq(userBan.userId, userId), isNull(userBan.liftedAt)))
      .returning();
    if (!row) throw new ConflictError("Pengguna ini tidak sedang diban");

    await recordAuditLog(tx, {
      actorId: adminId,
      action: "user.unban",
      targetType: "user",
      targetId: userId,
      metadata: { reason: row.reason },
    });
    return row;
  });
}

/**
 * `userAddress` carries no invariant beyond its own FK (no "max N addresses", no
 * geocoding) — a plain insert, same shape as `catalog.service.createStore`. Needed by
 * checkout (`cart.service.addCartLine`'s `destinationAddressId`), which has no other
 * source for it (UI plan §2.3).
 */
export async function createUserAddress(
  db: Database,
  input: {
    userId: string;
    label: string;
    fullAddress: string;
    city: string;
    province: string;
    postalCode: string;
    isDefault?: boolean;
  },
) {
  return db.transaction(async (tx) => {
    if (input.isDefault) {
      await tx
        .update(userAddress)
        .set({ isDefault: false })
        .where(and(eq(userAddress.userId, input.userId), eq(userAddress.isDefault, true)));
    }

    const [row] = await tx
      .insert(userAddress)
      .values({
        userId: input.userId,
        label: input.label,
        fullAddress: input.fullAddress,
        city: input.city,
        province: input.province,
        postalCode: input.postalCode,
        isDefault: input.isDefault ?? false,
      })
      .returning();
    return row;
  });
}

export async function deleteUserAddress(db: Database, addressId: string, userId: string) {
  await db
    .delete(userAddress)
    .where(and(eq(userAddress.id, addressId), eq(userAddress.userId, userId)));
}

// ---------------------------------------------------------------------------
// Payout destinations (audit U1.1)
//
// `user_bank_info` existed from the first migration and had NO write path in production
// code — only `Fixtures.createBankInfo` ever inserted a row. `requestWithdrawal` requires
// a `bankInfoId`, so withdrawal was unreachable end to end: not merely "no web UI", but
// `/api/v1/withdrawals` too, because no client could obtain a valid id to send.
//
// Deliberately the same shape as `createUserAddress`/`deleteUserAddress` above rather than
// a new one — both are "a saved detail belonging to one user", and the ownership rule is
// the same rule.
// ---------------------------------------------------------------------------

export async function createUserBankInfo(
  db: Database,
  input: {
    userId: string;
    bankName: string;
    accountNumber: string;
    accountHolderName: string;
  },
) {
  const [row] = await db
    .insert(userBankInfo)
    .values({
      userId: input.userId,
      bankName: input.bankName,
      accountNumber: input.accountNumber,
      accountHolderName: input.accountHolderName,
    })
    .returning();
  return row;
}

/**
 * Ownership is in the WHERE clause, not a read-then-delete: a row belonging to someone
 * else simply does not match, so there is no window between the check and the write and no
 * way to probe whether an id exists.
 *
 * `withdrawal_request.bank_info_id` is `onDelete: "restrict"` on purpose ("editing bank
 * details later cannot redirect an in-flight payout"), so deleting an account any
 * withdrawal has ever pointed at raises a FK violation. That is the correct outcome; it
 * just has to reach the user as an explanation rather than a 500.
 */
export async function deleteUserBankInfo(db: Database, bankInfoId: string, userId: string) {
  try {
    await db
      .delete(userBankInfo)
      .where(and(eq(userBankInfo.id, bankInfoId), eq(userBankInfo.userId, userId)));
  } catch (error) {
    if (sqlStateOf(error) === SQLSTATE.FOREIGN_KEY_VIOLATION) {
      throw new ConflictError(
        "Rekening ini dipakai oleh penarikan dana yang sudah tercatat — tidak bisa dihapus",
      );
    }
    throw error;
  }
}
