import { describe, it, expect, afterEach, beforeEach, vi } from "vitest";
import { eq } from "drizzle-orm";
import { db } from "@/db/client";
import { withdrawalHistory, withdrawalRequest } from "@/db/schema/withdrawal";
import { Fixtures } from "@/db/testing/fixtures";
import { renterSpendableBalance } from "@/modules/ledger/service";
import { requestWithdrawal } from "@/modules/withdrawal/service";
import { listAuditLogs } from "@/modules/admin/queries";

vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));

const currentUser = vi.hoisted(() => ({ id: "", role: "user" as "user" | "admin" }));
vi.mock("@/lib/session", async () => {
  const { UnauthorizedError } = await import("@/lib/errors");
  return {
    requireRole: async (role: "admin") => {
      if (!currentUser.id) throw new Error("test did not set a current user");
      if (currentUser.role !== role) throw new UnauthorizedError(`Requires role ${role}`);
      return { user: { id: currentUser.id, role: currentUser.role } };
    },
  };
});

const { markWithdrawalPaidAction, failWithdrawalAction } = await import("./actions");

const fixtures = new Fixtures();
beforeEach(() => {
  currentUser.id = "";
  currentUser.role = "user";
});
afterEach(async () => {
  await fixtures.cleanup();
});

async function seedPendingWithdrawal(amount = 200_000n) {
  const userId = await fixtures.createUser();
  await fixtures.creditBalance(userId, 500_000n);
  const bankInfoId = await fixtures.createBankInfo(userId);
  const req = await requestWithdrawal(db, {
    scope: "renter",
    scopeId: userId,
    userId,
    amount,
    bankInfoId,
  });
  return { userId, withdrawalRequestId: req.withdrawalRequestId };
}

describe("markWithdrawalPaidAction", () => {
  it("refuses a non-admin", async () => {
    const seeded = await seedPendingWithdrawal();
    currentUser.id = seeded.userId;
    currentUser.role = "user";

    const result = await markWithdrawalPaidAction({ withdrawalRequestId: seeded.withdrawalRequestId });

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe("UNAUTHORIZED");
    const [row] = await db
      .select({ state: withdrawalRequest.state })
      .from(withdrawalRequest)
      .where(eq(withdrawalRequest.id, seeded.withdrawalRequestId));
    expect(row.state).toBe("pending");
  });

  it("marks paid, attributes the admin, and audits (Q2.2/Q2.3)", async () => {
    const seeded = await seedPendingWithdrawal();
    const adminId = await fixtures.createUser("admin");
    currentUser.id = adminId;
    currentUser.role = "admin";

    const result = await markWithdrawalPaidAction({ withdrawalRequestId: seeded.withdrawalRequestId });
    expect(result.ok).toBe(true);

    const history = await db
      .select()
      .from(withdrawalHistory)
      .where(eq(withdrawalHistory.withdrawalRequestId, seeded.withdrawalRequestId));
    const paidRow = history.find((h) => h.toState === "paid")!;
    // Honest from_state: this request never reached `processing`.
    expect(paidRow.fromState).toBe("pending");
    expect(paidRow.actorKind).toBe("admin");
    expect(paidRow.actorId).toBe(adminId);

    const { entries } = await listAuditLogs(db, { actorId: adminId });
    expect(entries[0]).toMatchObject({ action: "withdrawal.mark_paid" });
  });

  it("a second click reports a conflict rather than claiming success", async () => {
    const seeded = await seedPendingWithdrawal();
    const adminId = await fixtures.createUser("admin");
    currentUser.id = adminId;
    currentUser.role = "admin";

    const first = await markWithdrawalPaidAction({ withdrawalRequestId: seeded.withdrawalRequestId });
    const second = await markWithdrawalPaidAction({ withdrawalRequestId: seeded.withdrawalRequestId });

    expect(first.ok).toBe(true);
    expect(second.ok).toBe(false);
    if (!second.ok) expect(second.error.code).toBe("CONFLICT");
  });

  it("two simultaneous clicks pay out once", async () => {
    const seeded = await seedPendingWithdrawal();
    const adminId = await fixtures.createUser("admin");
    currentUser.id = adminId;
    currentUser.role = "admin";

    const results = await Promise.all([
      markWithdrawalPaidAction({ withdrawalRequestId: seeded.withdrawalRequestId }),
      markWithdrawalPaidAction({ withdrawalRequestId: seeded.withdrawalRequestId }),
    ]);

    expect(results.filter((r) => r.ok)).toHaveLength(1);
    const paidRows = (
      await db
        .select()
        .from(withdrawalHistory)
        .where(eq(withdrawalHistory.withdrawalRequestId, seeded.withdrawalRequestId))
    ).filter((h) => h.toState === "paid");
    expect(paidRows).toHaveLength(1);
  });
});

describe("failWithdrawalAction", () => {
  it("returns the funds and records the reason", async () => {
    const seeded = await seedPendingWithdrawal();
    const adminId = await fixtures.createUser("admin");
    currentUser.id = adminId;
    currentUser.role = "admin";

    expect(await renterSpendableBalance(db, seeded.userId)).toBe(300_000n);

    const result = await failWithdrawalAction({
      withdrawalRequestId: seeded.withdrawalRequestId,
      reason: "rekening tujuan ditutup",
    });
    expect(result.ok).toBe(true);

    expect(await renterSpendableBalance(db, seeded.userId)).toBe(500_000n);
    const [row] = await db
      .select()
      .from(withdrawalRequest)
      .where(eq(withdrawalRequest.id, seeded.withdrawalRequestId));
    expect(row.state).toBe("failed");
    expect(row.failureReason).toBe("rekening tujuan ditutup");

    const { entries } = await listAuditLogs(db, { actorId: adminId });
    expect(entries[0]).toMatchObject({ action: "withdrawal.fail" });
  });

  it("requires a reason", async () => {
    const seeded = await seedPendingWithdrawal();
    const adminId = await fixtures.createUser("admin");
    currentUser.id = adminId;
    currentUser.role = "admin";

    const result = await failWithdrawalAction({
      withdrawalRequestId: seeded.withdrawalRequestId,
      reason: "   ",
    });

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe("VALIDATION_ERROR");
  });

  it("refuses a non-admin", async () => {
    const seeded = await seedPendingWithdrawal();
    currentUser.id = seeded.userId;
    currentUser.role = "user";

    const result = await failWithdrawalAction({
      withdrawalRequestId: seeded.withdrawalRequestId,
      reason: "coba curang",
    });

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe("UNAUTHORIZED");
  });
});
