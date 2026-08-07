import { describe, it, expect } from "vitest";
import { db } from "@/db/client";
import { user } from "./schema";
import { eq } from "drizzle-orm";
import * as identityService from "./service";

describe("identity fully-verified flow (integration, real Postgres)", () => {
  it("marks a user fully-verified only after email + phone + admin KYC review all pass", async () => {
    const email = `test-${Date.now()}@renthub.local`;
    const created = await identityService.signUp(db, { name: "Test Renter", email });
    expect(created.isFullyVerified).toBe(false);

    const emailVerif = await identityService.requestEmailVerification(db, created.id);
    await identityService.verifyEmail(db, emailVerif.token);

    let current = await db.query.user.findFirst({ where: eq(user.id, created.id) });
    expect(current?.emailVerified).toBe(true);
    expect(current?.isFullyVerified).toBe(false);

    const phoneVerif = await identityService.requestPhoneOtp(db, created.id, "+6281234567890");
    await identityService.verifyPhoneOtp(db, created.id, phoneVerif.otpCode);

    current = await db.query.user.findFirst({ where: eq(user.id, created.id) });
    expect(current?.phoneVerified).toBe(true);
    expect(current?.isFullyVerified).toBe(false);

    const { kycRequest } = await identityService.submitIdentification(db, created.id, {
      type: "ktp",
      number: "1234567890123456",
      fullName: "Test Renter",
      documentUrl: "https://example.local/doc.jpg",
    });

    current = await db.query.user.findFirst({ where: eq(user.id, created.id) });
    expect(current?.isFullyVerified).toBe(false);

    const status = await identityService.adminReviewKyc(db, kycRequest.id, "admin-1", { approve: true });
    expect(status).toBe("verified");

    current = await db.query.user.findFirst({ where: eq(user.id, created.id) });
    expect(current?.isFullyVerified).toBe(true);
  });

  it("rejects fully-verified status if admin declines the KYC review", async () => {
    const email = `test-reject-${Date.now()}@renthub.local`;
    const created = await identityService.signUp(db, { name: "Rejected Renter", email });

    const emailVerif = await identityService.requestEmailVerification(db, created.id);
    await identityService.verifyEmail(db, emailVerif.token);
    const phoneVerif = await identityService.requestPhoneOtp(db, created.id, "+6281234567891");
    await identityService.verifyPhoneOtp(db, created.id, phoneVerif.otpCode);

    const { kycRequest } = await identityService.submitIdentification(db, created.id, {
      type: "ktp",
      number: "9999999999999999",
      fullName: "Rejected Renter",
      documentUrl: "https://example.local/doc2.jpg",
    });

    await identityService.adminReviewKyc(db, kycRequest.id, "admin-1", { approve: false, note: "blurry photo" });

    const current = await db.query.user.findFirst({ where: eq(user.id, created.id) });
    expect(current?.isFullyVerified).toBe(false);
  });
});
