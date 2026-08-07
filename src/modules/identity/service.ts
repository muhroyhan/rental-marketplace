import { eq, and, isNull } from "drizzle-orm";
import type { db as Db } from "@/db/client";
import { NotFoundError, ConflictError } from "@/lib/errors";
import { addMinutes } from "@/lib/time";
import {
  user,
  emailVerification,
  phoneVerification,
  identification,
  identificationDocument,
  kycRequest,
  userBan,
} from "./schema";
import { generateOtpCode, generateVerificationToken, isEligibleForFullyVerified } from "./policy";

type Database = typeof Db;

export async function signUp(
  db: Database,
  input: { name: string; email: string; phone?: string; role?: "renter" | "vendor" },
) {
  const existing = await db.query.user.findFirst({ where: eq(user.email, input.email) });
  if (existing) throw new ConflictError(`Email already registered: ${input.email}`);

  const [created] = await db
    .insert(user)
    .values({ name: input.name, email: input.email, phone: input.phone, role: input.role ?? "renter" })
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

export async function banUser(db: Database, userId: string, adminId: string, reason: string) {
  const [row] = await db.insert(userBan).values({ userId, reason, bannedByAdminId: adminId }).returning();
  return row;
}
