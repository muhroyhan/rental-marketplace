import { describe, it, expect, afterEach, vi } from "vitest";
import { db } from "@/db/client";
import { session, user, userBan } from "./schema";
import { and, eq, inArray, isNull } from "drizzle-orm";
import { Fixtures } from "@/db/testing/fixtures";
import { ConflictError } from "@/lib/errors";
import * as identityService from "./service";
import { hasActiveBan } from "./queries";
import * as adminService from "@/modules/admin/service";
import { listAuditLogs } from "@/modules/admin/queries";

const fixtures = new Fixtures();
afterEach(async () => {
  await fixtures.cleanup();
});

describe("identity fully-verified flow (integration, real Postgres)", () => {
  it("marks a user fully-verified only after email + phone + admin KYC review all pass", async () => {
    const email = `test-${Date.now()}@renthub.local`;
    const created = await identityService.signUp(db, { name: "Test Renter", email });
    fixtures.trackUser(created.id);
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
    fixtures.trackUser(created.id);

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

describe("admin actions record an audit log entry", () => {
  it("adminReviewKyc logs kyc.approve / kyc.reject", async () => {
    const admin = await identityService.signUp(db, { name: "Admin", email: `admin-${Date.now()}@renthub.local` });
    fixtures.trackUser(admin.id);
    const renter = await identityService.signUp(db, { name: "Renter", email: `renter-${Date.now()}@renthub.local` });
    fixtures.trackUser(renter.id);

    const { kycRequest } = await identityService.submitIdentification(db, renter.id, {
      type: "ktp",
      number: "1111111111111111",
      fullName: "Renter",
      documentUrl: "https://example.local/doc.jpg",
    });

    await identityService.adminReviewKyc(db, kycRequest.id, admin.id, { approve: true });

    const { entries } = await listAuditLogs(db, { actorId: admin.id });
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ action: "kyc.approve", targetType: "kycRequest", targetId: kycRequest.id });
  });

  it("banUser logs user.ban with the reason in metadata", async () => {
    const admin = await identityService.signUp(db, { name: "Admin", email: `admin-ban-${Date.now()}@renthub.local` });
    fixtures.trackUser(admin.id);
    const renter = await identityService.signUp(db, { name: "Renter", email: `renter-ban-${Date.now()}@renthub.local` });
    fixtures.trackUser(renter.id);

    await identityService.banUser(db, renter.id, admin.id, "fraud");

    const { entries } = await listAuditLogs(db, { actorId: admin.id });
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ action: "user.ban", targetType: "user", targetId: renter.id });
    expect(entries[0].metadata).toEqual({ reason: "fraud" });
  });

  it("unbanUser logs user.unban and restores access", async () => {
    const admin = await identityService.signUp(db, { name: "Admin", email: `admin-unban-${Date.now()}@renthub.local` });
    fixtures.trackUser(admin.id);
    const renter = await identityService.signUp(db, { name: "Renter", email: `renter-unban-${Date.now()}@renthub.local` });
    fixtures.trackUser(renter.id);

    await identityService.banUser(db, renter.id, admin.id, "fraud");
    expect(await hasActiveBan(db, renter.id)).toBe(true);

    await identityService.unbanUser(db, renter.id, admin.id);
    expect(await hasActiveBan(db, renter.id)).toBe(false);

    const { entries } = await listAuditLogs(db, { actorId: admin.id, action: "user.unban" });
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ action: "user.unban", targetType: "user", targetId: renter.id });
    // The original ban reason is carried into the unban entry's metadata for traceability.
    expect(entries[0].metadata).toEqual({ reason: "fraud" });
  });

  it("unbanUser refuses a user who is not currently banned", async () => {
    const admin = await identityService.signUp(db, { name: "Admin", email: `admin-noban-${Date.now()}@renthub.local` });
    fixtures.trackUser(admin.id);
    const renter = await identityService.signUp(db, { name: "Renter", email: `renter-noban-${Date.now()}@renthub.local` });
    fixtures.trackUser(renter.id);

    await expect(identityService.unbanUser(db, renter.id, admin.id)).rejects.toThrow(ConflictError);

    await identityService.banUser(db, renter.id, admin.id, "fraud");
    await identityService.unbanUser(db, renter.id, admin.id);
    // Already lifted — a second unban must not silently succeed or double-log.
    await expect(identityService.unbanUser(db, renter.id, admin.id)).rejects.toThrow(ConflictError);
  });
});

// ===========================================================================
// Q3.2 — the platform must never lose its last reachable admin
// ===========================================================================

/** An admin created straight through the fixture, so `role` is set at insert time. */
async function seedAdmin(): Promise<string> {
  return fixtures.createUser("admin");
}

describe("banUser — last-admin protection (Q3.2)", () => {
  it("refuses to ban the only admin left", async () => {
    const [onlyAdmin, otherAdmin] = await Promise.all([seedAdmin(), seedAdmin()]);

    // Two admins exist, so banning one is allowed.
    await identityService.banUser(db, otherAdmin, onlyAdmin, "first one goes");

    // `onlyAdmin` is now the last unbanned admin — banning them would lock everyone out.
    await expect(identityService.banUser(db, onlyAdmin, onlyAdmin, "self lockout")).rejects.toThrow(
      ConflictError,
    );

    const [row] = await db
      .select({ id: userBan.id })
      .from(userBan)
      .where(and(eq(userBan.userId, onlyAdmin), isNull(userBan.liftedAt)));
    expect(row).toBeUndefined();
  });

  it("banning a non-admin is never blocked, however few admins remain", async () => {
    const admin = await seedAdmin();
    const renter = await fixtures.createUser();

    await identityService.banUser(db, renter, admin, "fraud");

    const [row] = await db.select({ id: userBan.id }).from(userBan).where(eq(userBan.userId, renter));
    expect(row).toBeDefined();
  });

  it("two concurrent bans on the last two admins: exactly one survives", async () => {
    const adminA = await seedAdmin();
    const adminB = await seedAdmin();
    const actor = await seedAdmin();
    // Take the third admin out first, so A and B really are the last two.
    await identityService.banUser(db, actor, adminA, "clear the field");

    /**
     * The race the `FOR UPDATE` over EVERY admin row exists for. Locking only the survivors
     * would let these two lock disjoint rows, each see the other as proof an admin remains,
     * and both commit — leaving zero reachable admins.
     */
    const results = await Promise.allSettled([
      identityService.banUser(db, adminA, adminB, "race A"),
      identityService.banUser(db, adminB, adminA, "race B"),
    ]);

    const fulfilled = results.filter((r) => r.status === "fulfilled");
    const rejected = results.filter((r) => r.status === "rejected");
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    // The loser must be turned away by the guard, not by a deadlock or a serialization abort —
    // those would also produce "exactly one winner" while proving nothing about the invariant.
    expect((rejected[0] as PromiseRejectedResult).reason).toBeInstanceOf(ConflictError);

    const survivors = await db
      .select({ id: user.id })
      .from(user)
      .leftJoin(userBan, and(eq(userBan.userId, user.id), isNull(userBan.liftedAt)))
      .where(and(eq(user.role, "admin"), isNull(userBan.id)));
    const survivorIds = survivors.map((row) => row.id);

    // Exactly one of the two contenders is still a reachable admin.
    const remaining = [adminA, adminB].filter((id) => survivorIds.includes(id));
    expect(remaining).toHaveLength(1);
  });
});

// ===========================================================================
// Q3.4 — the ban and its audit row are one atomic unit
// ===========================================================================

describe("banUser — atomicity (Q3.4)", () => {
  it("a failing audit write rolls the ban back with it", async () => {
    const admin = await seedAdmin();
    const renter = await fixtures.createUser();

    const spy = vi
      .spyOn(adminService, "recordAuditLog")
      .mockRejectedValueOnce(new Error("audit sink down"));

    await expect(identityService.banUser(db, renter, admin, "fraud")).rejects.toThrow("audit sink down");
    spy.mockRestore();

    // The ban must NOT survive the failed audit — that is the whole point of the transaction.
    const bans = await db.select({ id: userBan.id }).from(userBan).where(eq(userBan.userId, renter));
    expect(bans).toHaveLength(0);

    // And the user must still be able to act.
    expect(await hasActiveBan(db, renter)).toBe(false);
  });

  it("a successful ban writes the ban, the audit row and drops live sessions together", async () => {
    const admin = await seedAdmin();
    const renter = await fixtures.createUser();

    await db.insert(session).values({
      userId: renter,
      token: `tok-${Date.now()}-${Math.random().toString(36).slice(2)}`,
      expiresAt: new Date(Date.now() + 86_400_000),
    });

    await identityService.banUser(db, renter, admin, "fraud");

    expect(await hasActiveBan(db, renter)).toBe(true);
    const live = await db.select({ id: session.id }).from(session).where(eq(session.userId, renter));
    expect(live).toHaveLength(0);

    const { entries } = await listAuditLogs(db, { actorId: admin });
    expect(entries).toHaveLength(1);
  });
});

// ===========================================================================
// Q3.1 — role change exists, is guarded, and is audited
// ===========================================================================

describe("setUserRole (Q3.1)", () => {
  it("promotes a user and records the change in the audit log", async () => {
    const admin = await seedAdmin();
    const target = await fixtures.createUser();

    const updated = await identityService.setUserRole(db, {
      targetUserId: target,
      adminId: admin,
      role: "admin",
    });
    expect(updated.role).toBe("admin");

    const { entries } = await listAuditLogs(db, { actorId: admin });
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      action: "user.role_change",
      targetType: "user",
      targetId: target,
    });
    expect(entries[0].metadata).toEqual({ fromRole: "user", toRole: "admin" });
  });

  it("demotes an admin while another remains", async () => {
    const keeper = await seedAdmin();
    const demoted = await seedAdmin();

    await identityService.setUserRole(db, {
      targetUserId: demoted,
      adminId: keeper,
      role: "user",
    });

    const [row] = await db.select({ role: user.role }).from(user).where(eq(user.id, demoted));
    expect(row.role).toBe("user");
  });

  it("refuses to demote the last admin — reusing assertNotLastAdmin (Q3.2)", async () => {
    const onlyAdmin = await seedAdmin();

    await expect(
      identityService.setUserRole(db, {
        targetUserId: onlyAdmin,
        adminId: onlyAdmin,
        role: "user",
      }),
    ).rejects.toThrow(ConflictError);

    const [row] = await db.select({ role: user.role }).from(user).where(eq(user.id, onlyAdmin));
    expect(row.role).toBe("admin");
  });

  it("a banned admin does not count as a survivor", async () => {
    const stayingAdmin = await seedAdmin();
    const bannedAdmin = await seedAdmin();
    const spare = await seedAdmin();
    await identityService.banUser(db, bannedAdmin, spare, "compromised");
    // Now: stayingAdmin + spare are reachable, bannedAdmin is not.
    await identityService.setUserRole(db, { targetUserId: spare, adminId: stayingAdmin, role: "user" });

    // stayingAdmin is the last REACHABLE admin, even though `bannedAdmin` still has the role.
    await expect(
      identityService.setUserRole(db, {
        targetUserId: stayingAdmin,
        adminId: stayingAdmin,
        role: "user",
      }),
    ).rejects.toThrow(ConflictError);
  });

  it("rejects a no-op change rather than writing a misleading audit row", async () => {
    const admin = await seedAdmin();
    const target = await fixtures.createUser();

    await expect(
      identityService.setUserRole(db, { targetUserId: target, adminId: admin, role: "user" }),
    ).rejects.toThrow(ConflictError);

    const { entries } = await listAuditLogs(db, { actorId: admin });
    expect(entries).toHaveLength(0);
  });

  it("two concurrent demotions of the last two admins: exactly one succeeds", async () => {
    const adminA = await seedAdmin();
    const adminB = await seedAdmin();
    const actor = await seedAdmin();
    await identityService.setUserRole(db, { targetUserId: actor, adminId: adminA, role: "user" });

    const results = await Promise.allSettled([
      identityService.setUserRole(db, { targetUserId: adminA, adminId: adminB, role: "user" }),
      identityService.setUserRole(db, { targetUserId: adminB, adminId: adminA, role: "user" }),
    ]);

    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(results.filter((r) => r.status === "rejected")).toHaveLength(1);

    const remaining = await db
      .select({ id: user.id })
      .from(user)
      .where(and(eq(user.role, "admin"), inArray(user.id, [adminA, adminB])));
    expect(remaining).toHaveLength(1);
  });

  it("a failing audit write rolls the role change back", async () => {
    const admin = await seedAdmin();
    const target = await fixtures.createUser();

    const spy = vi
      .spyOn(adminService, "recordAuditLog")
      .mockRejectedValueOnce(new Error("audit sink down"));

    await expect(
      identityService.setUserRole(db, { targetUserId: target, adminId: admin, role: "admin" }),
    ).rejects.toThrow("audit sink down");
    spy.mockRestore();

    const [row] = await db.select({ role: user.role }).from(user).where(eq(user.id, target));
    expect(row.role).toBe("user");
  });
});
