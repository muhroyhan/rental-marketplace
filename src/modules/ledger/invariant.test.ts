import { describe, it, expect, afterEach } from "vitest";
import { db } from "@/db/client";
import { ledgerEntry } from "@/db/schema/ledger";
import { Fixtures } from "@/db/testing/fixtures";
import { sqlStateOf } from "@/modules/availability/policy";
import { assertRefundWithinCaptured, OverRefundError } from "@/modules/refund/policy";

const fixtures = new Fixtures();
afterEach(async () => {
  await fixtures.cleanup();
});

describe("ledger sum-zero invariant (plan §7.2)", () => {
  it("accepts a balanced transaction whose legs are inserted separately", async () => {
    const cash = await fixtures.createLedgerAccount("platform_cash");
    const vendor = await fixtures.createLedgerAccount("vendor_pending");
    const txId = await fixtures.createLedgerTransaction("payment_capture");

    await db.transaction(async (tx) => {
      await tx.insert(ledgerEntry).values({
        ledgerTransactionId: txId,
        accountId: cash,
        amount: 100_000n,
      });
      // Deferred to COMMIT, so this interim imbalance is fine.
      await tx.insert(ledgerEntry).values({
        ledgerTransactionId: txId,
        accountId: vendor,
        amount: -100_000n,
      });
    });

    const rows = await db.select().from(ledgerEntry);
    expect(rows.filter((r) => r.ledgerTransactionId === txId)).toHaveLength(2);
  });

  it("rejects an unbalanced transaction at COMMIT, not silently", async () => {
    const cash = await fixtures.createLedgerAccount("platform_cash");
    const txId = await fixtures.createLedgerTransaction("payment_capture");

    const failure = await db
      .transaction(async (tx) => {
        await tx.insert(ledgerEntry).values({
          ledgerTransactionId: txId,
          accountId: cash,
          amount: 100_000n,
        });
      })
      .catch((error: unknown) => error);

    expect(sqlStateOf(failure)).toBe("23514");
  });

  it("entries are append-only — a committed transaction cannot drift out of balance", async () => {
    const cash = await fixtures.createLedgerAccount("platform_cash");
    const vendor = await fixtures.createLedgerAccount("vendor_pending");
    const txId = await fixtures.createLedgerTransaction("payment_capture");

    await db.transaction(async (tx) => {
      await tx
        .insert(ledgerEntry)
        .values({ ledgerTransactionId: txId, accountId: cash, amount: 100_000n });
      await tx
        .insert(ledgerEntry)
        .values({ ledgerTransactionId: txId, accountId: vendor, amount: -100_000n });
    });

    const failure = await db.delete(ledgerEntry).catch((error: unknown) => error);
    expect(sqlStateOf(failure)).toBe("23514");
  });

  /**
   * The point of review E3, demonstrated rather than asserted: the DB trigger checks
   * BALANCE, and an absurd over-refund balances perfectly. Bounds have to come from
   * `modules/refund`.
   */
  it("E3: an over-refund is perfectly balanced and the DB accepts it happily", async () => {
    const cash = await fixtures.createLedgerAccount("platform_cash");
    const renter = await fixtures.createLedgerAccount("renter_balance");
    const txId = await fixtures.createLedgerTransaction("refund");

    const capturedFromRenter = 150_000n;
    const absurdRefund = 1_000_000_000n;

    // The database is entirely satisfied by this.
    await db.transaction(async (tx) => {
      await tx
        .insert(ledgerEntry)
        .values({ ledgerTransactionId: txId, accountId: cash, amount: -absurdRefund });
      await tx
        .insert(ledgerEntry)
        .values({ ledgerTransactionId: txId, accountId: renter, amount: absurdRefund });
    });

    const rows = await db.select().from(ledgerEntry);
    const sum = rows
      .filter((r) => r.ledgerTransactionId === txId)
      .reduce((total, row) => total + row.amount, 0n);
    expect(sum).toBe(0n);

    // Only the pure guard stops it.
    expect(() =>
      assertRefundWithinCaptured("line-1", [], absurdRefund, capturedFromRenter),
    ).toThrow(OverRefundError);
  });
});
