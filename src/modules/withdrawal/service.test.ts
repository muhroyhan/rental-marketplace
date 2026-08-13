import { describe, it, expect, afterEach } from "vitest";
import { eq } from "drizzle-orm";
import { db } from "@/db/client";
import { store } from "@/db/schema/catalog";
import { withdrawalRequest, withdrawalHistory } from "@/db/schema/withdrawal";
import { Fixtures } from "@/db/testing/fixtures";
import { ConflictError, NotFoundError, UnauthorizedError, ValidationError } from "@/lib/errors";
import { renterSpendableBalance, postLedgerTransaction } from "@/modules/ledger/service";
import { vendorAvailableBalance } from "@/modules/order/settlement";
import { MockPayoutProvider } from "@/integrations/payout/provider";
import { listAuditLogs } from "@/modules/admin/queries";
import {
  requestWithdrawal,
  dispatchWithdrawal,
  markWithdrawalPaid,
  failWithdrawal,
  reconcileWithdrawals,
  reservedBalance,
  withdrawableBalance,
} from "./service";

const fixtures = new Fixtures();
afterEach(async () => {
  await fixtures.cleanup();
});

/** A renter with spendable balance and a payout destination. */
async function seedRenter(amount: bigint) {
  const userId = await fixtures.createUser();
  await fixtures.creditBalance(userId, amount);
  const bankInfoId = await fixtures.createBankInfo(userId);
  return { userId, bankInfoId };
}

/** A vendor store with released (withdrawable) funds. */
async function seedVendor(amount: bigint) {
  const ownerId = await fixtures.createUser();
  const [storeRow] = await db
    .insert(store)
    .values({
      ownerId,
      name: "Withdraw Store",
      slug: `wd-store-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      city: "Jakarta",
      province: "DKI Jakarta",
    })
    .returning({ id: store.id });
  fixtures.trackStore(storeRow.id);

  await db.transaction(async (tx) => {
    const id = await postLedgerTransaction(tx, {
      kind: "adjustment",
      description: "test: seed vendor_available",
      entries: [
        { kind: "platform_cash", scopeId: null, amount },
        { kind: "vendor_available", scopeId: storeRow.id, amount: -amount },
      ],
    });
    if (id) fixtures.trackLedgerTransaction(id);
  });

  const bankInfoId = await fixtures.createBankInfo(ownerId);
  return { ownerId, storeId: storeRow.id, bankInfoId };
}

// ===========================================================================
// Step 1 — validate + reserve + record, one transaction (P3.1/P3.2)
// ===========================================================================

describe("requestWithdrawal — the reserve step", () => {
  it("moves funds out of the withdrawable account immediately", async () => {
    const { userId, bankInfoId } = await seedRenter(500_000n);

    const result = await requestWithdrawal(db, {
      scope: "renter",
      scopeId: userId,
      userId,
      amount: 200_000n,
      bankInfoId,
    });

    // No longer spendable...
    expect(await renterSpendableBalance(db, userId)).toBe(300_000n);
    // ...but not gone either — it is waiting for the outcome (K1/P1.1).
    expect(await reservedBalance(db, "renter", userId)).toBe(200_000n);

    const [row] = await db
      .select()
      .from(withdrawalRequest)
      .where(eq(withdrawalRequest.id, result.withdrawalRequestId));
    expect(row.state).toBe("pending");
    expect(row.dispatchedAt).toBeNull();
  });

  it("works the same for a vendor store", async () => {
    const { ownerId, storeId, bankInfoId } = await seedVendor(1_000_000n);

    await requestWithdrawal(db, {
      scope: "vendor",
      scopeId: storeId,
      userId: ownerId,
      amount: 400_000n,
      bankInfoId,
    });

    expect(await vendorAvailableBalance(db, storeId)).toBe(600_000n);
    expect(await reservedBalance(db, "vendor", storeId)).toBe(400_000n);
  });

  it("refuses more than the balance holds", async () => {
    const { userId, bankInfoId } = await seedRenter(100_000n);
    await expect(
      requestWithdrawal(db, {
        scope: "renter",
        scopeId: userId,
        userId,
        amount: 200_000n,
        bankInfoId,
      }),
    ).rejects.toThrow(/Saldo tidak cukup/);
  });

  it("refuses a non-positive amount", async () => {
    const { userId, bankInfoId } = await seedRenter(100_000n);
    await expect(
      requestWithdrawal(db, { scope: "renter", scopeId: userId, userId, amount: 0n, bankInfoId }),
    ).rejects.toThrow(ValidationError);
  });

  it("refuses someone else's balance and someone else's bank account", async () => {
    const { userId, bankInfoId } = await seedRenter(500_000n);
    const stranger = await fixtures.createUser();

    await expect(
      requestWithdrawal(db, {
        scope: "renter",
        scopeId: userId,
        userId: stranger,
        amount: 100_000n,
        bankInfoId,
      }),
    ).rejects.toThrow(UnauthorizedError);

    const strangerBank = await fixtures.createBankInfo(stranger);
    await expect(
      requestWithdrawal(db, {
        scope: "renter",
        scopeId: userId,
        userId,
        amount: 100_000n,
        bankInfoId: strangerBank,
      }),
    ).rejects.toThrow(UnauthorizedError);
  });

  it("a vendor cannot withdraw from a store they do not own", async () => {
    const { storeId } = await seedVendor(1_000_000n);
    const stranger = await fixtures.createUser();
    const strangerBank = await fixtures.createBankInfo(stranger);

    await expect(
      requestWithdrawal(db, {
        scope: "vendor",
        scopeId: storeId,
        userId: stranger,
        amount: 100_000n,
        bankInfoId: strangerBank,
      }),
    ).rejects.toThrow(UnauthorizedError);
  });
});

// ===========================================================================
// P3.1 / P3.3 — the races
// ===========================================================================

describe("concurrency (P3.1/P3.2/P3.3)", () => {
  it("two parallel withdrawals for a balance that funds ONE: exactly one succeeds", async () => {
    const { userId, bankInfoId } = await seedRenter(100_000n);

    const attempt = () =>
      requestWithdrawal(db, {
        scope: "renter",
        scopeId: userId,
        userId,
        amount: 100_000n,
        bankInfoId,
      });

    const results = await Promise.allSettled([attempt(), attempt()]);

    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(results.filter((r) => r.status === "rejected")).toHaveLength(1);
    // The invariant the whole design exists for: never overdrawn.
    expect(await renterSpendableBalance(db, userId)).toBe(0n);
    expect(await reservedBalance(db, "renter", userId)).toBe(100_000n);
  });

  it("two SMALL parallel withdrawals that both fit: still only one in flight (P3.3)", async () => {
    const { userId, bankInfoId } = await seedRenter(500_000n);

    const attempt = () =>
      requestWithdrawal(db, {
        scope: "renter",
        scopeId: userId,
        userId,
        amount: 50_000n,
        bankInfoId,
      });

    const results = await Promise.allSettled([attempt(), attempt()]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);

    const live = await db
      .select()
      .from(withdrawalRequest)
      .where(eq(withdrawalRequest.scopeId, userId));
    expect(live.filter((r) => r.state === "pending" || r.state === "processing")).toHaveLength(1);
  });

  it("a second request is refused while one is still in flight", async () => {
    const { userId, bankInfoId } = await seedRenter(500_000n);
    await requestWithdrawal(db, {
      scope: "renter",
      scopeId: userId,
      userId,
      amount: 50_000n,
      bankInfoId,
    });

    await expect(
      requestWithdrawal(db, {
        scope: "renter",
        scopeId: userId,
        userId,
        amount: 50_000n,
        bankInfoId,
      }),
    ).rejects.toThrow(/sedang diproses/);
  });
});

// ===========================================================================
// P2.4 — the debt gate
// ===========================================================================

describe("debt gate (P2.4)", () => {
  it("refuses while an outstanding debt claim exists", async () => {
    const userId = await fixtures.createUser();
    await fixtures.createDebtClaim(userId, 50_000n);
    await fixtures.creditBalance(userId, 500_000n); // balance is positive again
    const bankInfoId = await fixtures.createBankInfo(userId);

    await expect(
      requestWithdrawal(db, {
        scope: "renter",
        scopeId: userId,
        userId,
        amount: 100_000n,
        bankInfoId,
      }),
    ).rejects.toThrow(/tagihan tertunggak/);
  });

  it("refuses a renter whose balance is negative", async () => {
    const userId = await fixtures.createUser();
    await fixtures.createDebtClaim(userId, 50_000n);
    const bankInfoId = await fixtures.createBankInfo(userId);

    await expect(
      requestWithdrawal(db, {
        scope: "renter",
        scopeId: userId,
        userId,
        amount: 10_000n,
        bankInfoId,
      }),
    ).rejects.toThrow(); // debt gate fires first; either guard is a correct refusal
    expect(await withdrawableBalance(db, "renter", userId)).toBeLessThan(0n);
  });
});

// ===========================================================================
// Steps 2 & 3 — provider, timeout, idempotency (P1.2/P1.3/P1.4)
// ===========================================================================

describe("dispatchWithdrawal", () => {
  it("happy path: pending -> processing, funds still reserved", async () => {
    const { userId, bankInfoId } = await seedRenter(500_000n);
    const provider = new MockPayoutProvider();
    const req = await requestWithdrawal(db, {
      scope: "renter",
      scopeId: userId,
      userId,
      amount: 200_000n,
      bankInfoId,
    });

    const result = await dispatchWithdrawal(db, req.withdrawalRequestId, provider);
    expect(result.state).toBe("processing");

    const [row] = await db
      .select()
      .from(withdrawalRequest)
      .where(eq(withdrawalRequest.id, req.withdrawalRequestId));
    expect(row.state).toBe("processing");
    expect(row.providerReference).toBeTruthy();
    expect(row.dispatchedAt).not.toBeNull();
    // Not paid out yet — nothing has left the platform.
    expect(await reservedBalance(db, "renter", userId)).toBe(200_000n);
  });

  it("P1.2: the same request dispatched twice produces ONE disbursement", async () => {
    const { userId, bankInfoId } = await seedRenter(500_000n);
    const provider = new MockPayoutProvider();
    const req = await requestWithdrawal(db, {
      scope: "renter",
      scopeId: userId,
      userId,
      amount: 200_000n,
      bankInfoId,
    });

    await dispatchWithdrawal(db, req.withdrawalRequestId, provider);
    // A second dispatch is refused by the state guard before it reaches the provider...
    await expect(dispatchWithdrawal(db, req.withdrawalRequestId, provider)).rejects.toThrow(
      ConflictError,
    );
    // ...and even if it had, the key collapses it.
    expect(provider.disbursementsFor(req.withdrawalRequestId)).toBe(1);
    expect(provider.callsFor(req.withdrawalRequestId)).toHaveLength(1);
  });

  it("P1.4: a timeout leaves it pending, funds reserved, and a second withdrawal refused", async () => {
    const { userId, bankInfoId } = await seedRenter(500_000n);
    const provider = new MockPayoutProvider();
    provider.setBehaviour("timeout");

    const req = await requestWithdrawal(db, {
      scope: "renter",
      scopeId: userId,
      userId,
      amount: 200_000n,
      bankInfoId,
    });
    const result = await dispatchWithdrawal(db, req.withdrawalRequestId, provider);
    expect(result).toEqual({ state: "pending", reason: "timeout" });

    const [row] = await db
      .select()
      .from(withdrawalRequest)
      .where(eq(withdrawalRequest.id, req.withdrawalRequestId));
    expect(row.state).toBe("pending");
    // Funds NOT released back — the outcome is unknown, not failed.
    expect(await reservedBalance(db, "renter", userId)).toBe(200_000n);
    expect(await renterSpendableBalance(db, userId)).toBe(300_000n);
    // The clock started, so reconciliation can find it later.
    expect(row.dispatchedAt).not.toBeNull();

    // And the money cannot be withdrawn a second time meanwhile.
    await expect(
      requestWithdrawal(db, {
        scope: "renter",
        scopeId: userId,
        userId,
        amount: 200_000n,
        bankInfoId,
      }),
    ).rejects.toThrow(/sedang diproses/);
  });

  it("a rejection unwinds the reservation immediately", async () => {
    const { userId, bankInfoId } = await seedRenter(500_000n);
    const provider = new MockPayoutProvider();
    provider.setBehaviour("reject");

    const req = await requestWithdrawal(db, {
      scope: "renter",
      scopeId: userId,
      userId,
      amount: 200_000n,
      bankInfoId,
    });
    const result = await dispatchWithdrawal(db, req.withdrawalRequestId, provider);
    expect(result.state).toBe("failed");

    expect(await renterSpendableBalance(db, userId)).toBe(500_000n);
    expect(await reservedBalance(db, "renter", userId)).toBe(0n);
  });
});

// ===========================================================================
// Settlement + reconciliation
// ===========================================================================

describe("settlement and reconciliation (P1.5)", () => {
  it("paid: the reservation becomes platform cash, once", async () => {
    const { userId, bankInfoId } = await seedRenter(500_000n);
    const provider = new MockPayoutProvider();
    const req = await requestWithdrawal(db, {
      scope: "renter",
      scopeId: userId,
      userId,
      amount: 200_000n,
      bankInfoId,
    });
    await dispatchWithdrawal(db, req.withdrawalRequestId, provider);

    expect(await markWithdrawalPaid(db, { withdrawalRequestId: req.withdrawalRequestId })).toBe(true);
    expect(await reservedBalance(db, "renter", userId)).toBe(0n);
    expect(await renterSpendableBalance(db, userId)).toBe(300_000n);

    // A replayed webhook moves nothing.
    expect(await markWithdrawalPaid(db, { withdrawalRequestId: req.withdrawalRequestId })).toBe(false);
    expect(await reservedBalance(db, "renter", userId)).toBe(0n);
  });

  it("failed: the reservation goes back, once", async () => {
    const { userId, bankInfoId } = await seedRenter(500_000n);
    const provider = new MockPayoutProvider();
    const req = await requestWithdrawal(db, {
      scope: "renter",
      scopeId: userId,
      userId,
      amount: 200_000n,
      bankInfoId,
    });
    await dispatchWithdrawal(db, req.withdrawalRequestId, provider);

    expect(
      await failWithdrawal(db, { withdrawalRequestId: req.withdrawalRequestId, reason: "rekening salah" }),
    ).toBe(true);
    expect(await renterSpendableBalance(db, userId)).toBe(500_000n);

    expect(
      await failWithdrawal(db, { withdrawalRequestId: req.withdrawalRequestId, reason: "again" }),
    ).toBe(false);
    expect(await renterSpendableBalance(db, userId)).toBe(500_000n);
  });

  it("reconcile finds the truth behind a timeout, and is idempotent", async () => {
    const { userId, bankInfoId } = await seedRenter(500_000n);
    const provider = new MockPayoutProvider();
    provider.setBehaviour("timeout");

    const req = await requestWithdrawal(db, {
      scope: "renter",
      scopeId: userId,
      userId,
      amount: 200_000n,
      bankInfoId,
    });
    await dispatchWithdrawal(db, req.withdrawalRequestId, provider);

    // The transfer actually completed; we just never heard.
    provider.setStatus(`mock-payout-${req.withdrawalRequestId}`, "paid");

    const first = await reconcileWithdrawals(db, provider, { olderThanMinutes: 0 });
    expect(first.paid).toBe(1);
    expect(await reservedBalance(db, "renter", userId)).toBe(0n);
    expect(await renterSpendableBalance(db, userId)).toBe(300_000n);

    const second = await reconcileWithdrawals(db, provider, { olderThanMinutes: 0 });
    expect(second.paid).toBe(0);
    expect(await renterSpendableBalance(db, userId)).toBe(300_000n);
  });

  it("reconcile leaves a still-pending payout exactly as it is", async () => {
    const { userId, bankInfoId } = await seedRenter(500_000n);
    const provider = new MockPayoutProvider();
    const req = await requestWithdrawal(db, {
      scope: "renter",
      scopeId: userId,
      userId,
      amount: 200_000n,
      bankInfoId,
    });
    await dispatchWithdrawal(db, req.withdrawalRequestId, provider);

    const result = await reconcileWithdrawals(db, provider, { olderThanMinutes: 0 });
    expect(result).toMatchObject({ examined: 1, paid: 0, failed: 0 });

    const [row] = await db
      .select()
      .from(withdrawalRequest)
      .where(eq(withdrawalRequest.id, req.withdrawalRequestId));
    expect(row.state).toBe("processing");
    expect(await reservedBalance(db, "renter", userId)).toBe(200_000n);
  });

  it("reconcile marks a provider-confirmed failure and returns the funds", async () => {
    const { userId, bankInfoId } = await seedRenter(500_000n);
    const provider = new MockPayoutProvider();
    const req = await requestWithdrawal(db, {
      scope: "renter",
      scopeId: userId,
      userId,
      amount: 200_000n,
      bankInfoId,
    });
    await dispatchWithdrawal(db, req.withdrawalRequestId, provider);
    provider.setStatus(`mock-payout-${req.withdrawalRequestId}`, "failed");

    // `trustMockFailures` because a mock has no authority to unwind real money in production
    // (Q2.1). This test is asserting the REAL-provider path, so it opts in deliberately.
    const result = await reconcileWithdrawals(db, provider, {
      olderThanMinutes: 0,
      trustMockFailures: true,
    });
    expect(result.failed).toBe(1);
    expect(await renterSpendableBalance(db, userId)).toBe(500_000n);
  });

  it("once settled, the account is free for a new withdrawal", async () => {
    const { userId, bankInfoId } = await seedRenter(500_000n);
    const provider = new MockPayoutProvider();
    const first = await requestWithdrawal(db, {
      scope: "renter",
      scopeId: userId,
      userId,
      amount: 200_000n,
      bankInfoId,
    });
    await dispatchWithdrawal(db, first.withdrawalRequestId, provider);
    await markWithdrawalPaid(db, { withdrawalRequestId: first.withdrawalRequestId });

    const second = await requestWithdrawal(db, {
      scope: "renter",
      scopeId: userId,
      userId,
      amount: 100_000n,
      bankInfoId,
    });
    expect(second.withdrawalRequestId).not.toBe(first.withdrawalRequestId);

    const history = await db
      .select()
      .from(withdrawalHistory)
      .where(eq(withdrawalHistory.withdrawalRequestId, first.withdrawalRequestId));
    expect(history.map((h) => h.toState)).toEqual(["pending", "processing", "paid"]);
  });
});

// ===========================================================================
// Q2.1 — the hourly cron's DEFAULT provider must never reverse a healthy payout
// ===========================================================================

describe("reconcileWithdrawals with the production default provider (Q2.1)", () => {
  /**
   * The regression this file exists to prevent. `reconcileWithdrawalsJob` calls
   * `reconcileWithdrawals(db)` with NO provider argument, so it gets a fresh
   * `MockPayoutProvider` whose status map is empty. Before Q2.1 that answered "failed" for
   * every reference, and an hour after a successful dispatch the funds bounced back with a
   * history entry claiming the provider had rejected them.
   *
   * Note the missing third argument on the `reconcileWithdrawals` call below — passing a
   * provider here would test something the cron never does.
   */
  it("leaves a successfully dispatched withdrawal in `processing`", async () => {
    const { userId, bankInfoId } = await seedRenter(500_000n);
    const req = await requestWithdrawal(db, {
      scope: "renter",
      scopeId: userId,
      userId,
      amount: 200_000n,
      bankInfoId,
    });

    // Dispatch through the default provider too — exactly the production pairing.
    const dispatched = await dispatchWithdrawal(db, req.withdrawalRequestId);
    expect(dispatched.state).toBe("processing");

    // Age it past the cutoff, as an hour of real time would.
    await db
      .update(withdrawalRequest)
      .set({ dispatchedAt: new Date(Date.now() - 60 * 60 * 1000) })
      .where(eq(withdrawalRequest.id, req.withdrawalRequestId));

    const result = await reconcileWithdrawals(db);
    expect(result).toMatchObject({ examined: 1, paid: 0, failed: 0 });

    const [row] = await db
      .select()
      .from(withdrawalRequest)
      .where(eq(withdrawalRequest.id, req.withdrawalRequestId));
    expect(row.state).toBe("processing");
    expect(row.failureReason).toBeNull();

    // The money must still be reserved, not handed back.
    expect(await reservedBalance(db, "renter", userId)).toBe(200_000n);
    expect(await renterSpendableBalance(db, userId)).toBe(300_000n);

    const history = await db
      .select()
      .from(withdrawalHistory)
      .where(eq(withdrawalHistory.withdrawalRequestId, req.withdrawalRequestId));
    expect(history.map((h) => h.toState)).toEqual(["pending", "processing"]);
  });

  it("an unknown reference is not a failure even when the request never dispatched", async () => {
    const { userId, bankInfoId } = await seedRenter(500_000n);
    const req = await requestWithdrawal(db, {
      scope: "renter",
      scopeId: userId,
      userId,
      amount: 200_000n,
      bankInfoId,
    });

    // Never dispatched: no provider reference at all, the timeout-on-first-call shape.
    await db
      .update(withdrawalRequest)
      .set({ dispatchedAt: new Date(Date.now() - 60 * 60 * 1000) })
      .where(eq(withdrawalRequest.id, req.withdrawalRequestId));

    const result = await reconcileWithdrawals(db);
    expect(result).toMatchObject({ paid: 0, failed: 0 });

    const [row] = await db
      .select()
      .from(withdrawalRequest)
      .where(eq(withdrawalRequest.id, req.withdrawalRequestId));
    expect(row.state).toBe("pending");
    expect(await reservedBalance(db, "renter", userId)).toBe(200_000n);
  });

  it("a mock's explicit `failed` verdict is ignored unless trusted deliberately", async () => {
    const { userId, bankInfoId } = await seedRenter(500_000n);
    const provider = new MockPayoutProvider();
    const req = await requestWithdrawal(db, {
      scope: "renter",
      scopeId: userId,
      userId,
      amount: 200_000n,
      bankInfoId,
    });
    await dispatchWithdrawal(db, req.withdrawalRequestId, provider);
    provider.setStatus(`mock-payout-${req.withdrawalRequestId}`, "failed");

    // Same provider, same verdict, no opt-in: nothing moves.
    const guarded = await reconcileWithdrawals(db, provider, { olderThanMinutes: 0 });
    expect(guarded.failed).toBe(0);
    expect(await renterSpendableBalance(db, userId)).toBe(300_000n);

    // With the opt-in, the real-provider path runs.
    const trusted = await reconcileWithdrawals(db, provider, {
      olderThanMinutes: 0,
      trustMockFailures: true,
    });
    expect(trusted.failed).toBe(1);
    expect(await renterSpendableBalance(db, userId)).toBe(500_000n);
  });
});

// ===========================================================================
// Q2.2 / Q2.3 — an honest history: real from_state, and who caused it
// ===========================================================================

describe("withdrawal_history fidelity (Q2.2) and actor attribution (Q2.3)", () => {
  it("mark-paid straight from `pending` records pending -> paid, not a fabricated processing", async () => {
    const { userId, bankInfoId } = await seedRenter(500_000n);
    const req = await requestWithdrawal(db, {
      scope: "renter",
      scopeId: userId,
      userId,
      amount: 200_000n,
      bankInfoId,
    });

    // Never dispatched: the request is still `pending`.
    const [before] = await db
      .select({ state: withdrawalRequest.state })
      .from(withdrawalRequest)
      .where(eq(withdrawalRequest.id, req.withdrawalRequestId));
    expect(before.state).toBe("pending");

    await markWithdrawalPaid(db, { withdrawalRequestId: req.withdrawalRequestId });

    const history = await db
      .select()
      .from(withdrawalHistory)
      .where(eq(withdrawalHistory.withdrawalRequestId, req.withdrawalRequestId));
    const paidRow = history.find((h) => h.toState === "paid")!;
    // Before Q2.2 this said "processing" — a transition that never happened.
    expect(paidRow.fromState).toBe("pending");
  });

  it("mark-paid from `processing` records processing -> paid", async () => {
    const { userId, bankInfoId } = await seedRenter(500_000n);
    const provider = new MockPayoutProvider();
    const req = await requestWithdrawal(db, {
      scope: "renter",
      scopeId: userId,
      userId,
      amount: 200_000n,
      bankInfoId,
    });
    await dispatchWithdrawal(db, req.withdrawalRequestId, provider);

    await markWithdrawalPaid(db, { withdrawalRequestId: req.withdrawalRequestId });

    const history = await db
      .select()
      .from(withdrawalHistory)
      .where(eq(withdrawalHistory.withdrawalRequestId, req.withdrawalRequestId));
    expect(history.find((h) => h.toState === "paid")!.fromState).toBe("processing");
  });

  it("failure from `pending` records pending -> failed", async () => {
    const { userId, bankInfoId } = await seedRenter(500_000n);
    const req = await requestWithdrawal(db, {
      scope: "renter",
      scopeId: userId,
      userId,
      amount: 200_000n,
      bankInfoId,
    });

    await failWithdrawal(db, { withdrawalRequestId: req.withdrawalRequestId, reason: "rekening salah" });

    const history = await db
      .select()
      .from(withdrawalHistory)
      .where(eq(withdrawalHistory.withdrawalRequestId, req.withdrawalRequestId));
    expect(history.find((h) => h.toState === "failed")!.fromState).toBe("pending");
  });

  it("an admin mark-paid is attributed to that admin and audited", async () => {
    const { userId, bankInfoId } = await seedRenter(500_000n);
    const adminId = await fixtures.createUser("admin");
    const req = await requestWithdrawal(db, {
      scope: "renter",
      scopeId: userId,
      userId,
      amount: 200_000n,
      bankInfoId,
    });

    await markWithdrawalPaid(db, {
      withdrawalRequestId: req.withdrawalRequestId,
      actor: { kind: "admin", adminId },
    });

    const history = await db
      .select()
      .from(withdrawalHistory)
      .where(eq(withdrawalHistory.withdrawalRequestId, req.withdrawalRequestId));
    const paidRow = history.find((h) => h.toState === "paid")!;
    expect(paidRow.actorKind).toBe("admin");
    expect(paidRow.actorId).toBe(adminId);

    const { entries } = await listAuditLogs(db, { actorId: adminId });
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      action: "withdrawal.mark_paid",
      targetType: "withdrawalRequest",
      targetId: req.withdrawalRequestId,
    });
  });

  it("an admin failure is attributed and audited too", async () => {
    const { userId, bankInfoId } = await seedRenter(500_000n);
    const adminId = await fixtures.createUser("admin");
    const req = await requestWithdrawal(db, {
      scope: "renter",
      scopeId: userId,
      userId,
      amount: 200_000n,
      bankInfoId,
    });

    await failWithdrawal(db, {
      withdrawalRequestId: req.withdrawalRequestId,
      reason: "transfer ditolak bank",
      actor: { kind: "admin", adminId },
    });

    const history = await db
      .select()
      .from(withdrawalHistory)
      .where(eq(withdrawalHistory.withdrawalRequestId, req.withdrawalRequestId));
    const failedRow = history.find((h) => h.toState === "failed")!;
    expect(failedRow.actorKind).toBe("admin");
    expect(failedRow.actorId).toBe(adminId);

    const { entries } = await listAuditLogs(db, { actorId: adminId });
    expect(entries[0]).toMatchObject({ action: "withdrawal.fail" });
  });

  it("the reconcile job is recorded as `job`, with no actor id and no audit row", async () => {
    const { userId, bankInfoId } = await seedRenter(500_000n);
    const provider = new MockPayoutProvider();
    const req = await requestWithdrawal(db, {
      scope: "renter",
      scopeId: userId,
      userId,
      amount: 200_000n,
      bankInfoId,
    });
    await dispatchWithdrawal(db, req.withdrawalRequestId, provider);
    provider.setStatus(`mock-payout-${req.withdrawalRequestId}`, "paid");

    await reconcileWithdrawals(db, provider, { olderThanMinutes: 0 });

    const history = await db
      .select()
      .from(withdrawalHistory)
      .where(eq(withdrawalHistory.withdrawalRequestId, req.withdrawalRequestId));
    const paidRow = history.find((h) => h.toState === "paid")!;
    expect(paidRow.actorKind).toBe("job");
    expect(paidRow.actorId).toBeNull();
  });

  it("the request's own lifecycle rows stay `system`", async () => {
    const { userId, bankInfoId } = await seedRenter(500_000n);
    const req = await requestWithdrawal(db, {
      scope: "renter",
      scopeId: userId,
      userId,
      amount: 200_000n,
      bankInfoId,
    });

    const history = await db
      .select()
      .from(withdrawalHistory)
      .where(eq(withdrawalHistory.withdrawalRequestId, req.withdrawalRequestId));
    expect(history).toHaveLength(1);
    expect(history[0]).toMatchObject({ toState: "pending", actorKind: "system", actorId: null });
  });
});

// ===========================================================================
// R2.4 / R2.5 — an actor claiming to be an admin must prove it
// ===========================================================================

describe("withdrawal settlement rejects a non-admin actor (R2.4)", () => {
  it("markWithdrawalPaid refuses a plain user posing as admin", async () => {
    const { userId, bankInfoId } = await seedRenter(500_000n);
    const impostor = await fixtures.createUser();
    const req = await requestWithdrawal(db, {
      scope: "renter",
      scopeId: userId,
      userId,
      amount: 200_000n,
      bankInfoId,
    });

    await expect(
      markWithdrawalPaid(db, {
        withdrawalRequestId: req.withdrawalRequestId,
        actor: { kind: "admin", adminId: impostor },
      }),
    ).rejects.toThrow(UnauthorizedError);

    // Money must not have moved, and the request must still be settleable by a real admin.
    const [row] = await db
      .select()
      .from(withdrawalRequest)
      .where(eq(withdrawalRequest.id, req.withdrawalRequestId));
    expect(row.state).toBe("pending");
    expect(await reservedBalance(db, "renter", userId)).toBe(200_000n);
  });

  it("failWithdrawal refuses a plain user posing as admin — funds stay reserved", async () => {
    const { userId, bankInfoId } = await seedRenter(500_000n);
    const impostor = await fixtures.createUser();
    const req = await requestWithdrawal(db, {
      scope: "renter",
      scopeId: userId,
      userId,
      amount: 200_000n,
      bankInfoId,
    });

    await expect(
      failWithdrawal(db, {
        withdrawalRequestId: req.withdrawalRequestId,
        reason: "pura-pura gagal",
        actor: { kind: "admin", adminId: impostor },
      }),
    ).rejects.toThrow(UnauthorizedError);

    // The payoff of this attack would be a refund to a balance the attacker controls.
    expect(await renterSpendableBalance(db, userId)).toBe(300_000n);
    expect(await reservedBalance(db, "renter", userId)).toBe(200_000n);
  });

  it("an id that is not a user at all is refused too", async () => {
    const { userId, bankInfoId } = await seedRenter(500_000n);
    const req = await requestWithdrawal(db, {
      scope: "renter",
      scopeId: userId,
      userId,
      amount: 200_000n,
      bankInfoId,
    });

    await expect(
      markWithdrawalPaid(db, {
        withdrawalRequestId: req.withdrawalRequestId,
        actor: { kind: "admin", adminId: "ghost-user-does-not-exist" },
      }),
    ).rejects.toThrow(NotFoundError);
  });

  it("a real admin is still allowed, and the job/system paths are unaffected", async () => {
    const { userId, bankInfoId } = await seedRenter(500_000n);
    const adminId = await fixtures.createUser("admin");
    const req = await requestWithdrawal(db, {
      scope: "renter",
      scopeId: userId,
      userId,
      amount: 200_000n,
      bankInfoId,
    });

    expect(
      await markWithdrawalPaid(db, {
        withdrawalRequestId: req.withdrawalRequestId,
        actor: { kind: "admin", adminId },
      }),
    ).toBe(true);
  });
});

describe("dispatchWithdrawal records who triggered it (R2.5)", () => {
  it("attributes an admin-triggered dispatch, and refuses an impostor", async () => {
    const { userId, bankInfoId } = await seedRenter(500_000n);
    const adminId = await fixtures.createUser("admin");
    const impostor = await fixtures.createUser();
    const provider = new MockPayoutProvider();
    const req = await requestWithdrawal(db, {
      scope: "renter",
      scopeId: userId,
      userId,
      amount: 200_000n,
      bankInfoId,
    });

    await expect(
      dispatchWithdrawal(db, req.withdrawalRequestId, provider, {
        actor: { kind: "admin", adminId: impostor },
      }),
    ).rejects.toThrow(UnauthorizedError);
    // Refused before the provider was ever contacted.
    expect(provider.calls).toHaveLength(0);

    await dispatchWithdrawal(db, req.withdrawalRequestId, provider, {
      actor: { kind: "admin", adminId },
    });

    const history = await db
      .select()
      .from(withdrawalHistory)
      .where(eq(withdrawalHistory.withdrawalRequestId, req.withdrawalRequestId));
    const dispatched = history.find((h) => h.toState === "processing")!;
    expect(dispatched.actorKind).toBe("admin");
    expect(dispatched.actorId).toBe(adminId);
  });

  it("the default (automatic) dispatch stays attributed to `system`", async () => {
    const { userId, bankInfoId } = await seedRenter(500_000n);
    const provider = new MockPayoutProvider();
    const req = await requestWithdrawal(db, {
      scope: "renter",
      scopeId: userId,
      userId,
      amount: 200_000n,
      bankInfoId,
    });

    await dispatchWithdrawal(db, req.withdrawalRequestId, provider);

    const history = await db
      .select()
      .from(withdrawalHistory)
      .where(eq(withdrawalHistory.withdrawalRequestId, req.withdrawalRequestId));
    const dispatched = history.find((h) => h.toState === "processing")!;
    expect(dispatched.actorKind).toBe("system");
    expect(dispatched.actorId).toBeNull();
  });
});
