import { describe, it, expect, afterEach } from "vitest";
import { and, eq, sql } from "drizzle-orm";
import { db } from "@/db/client";
import { reservation } from "@/db/schema/availability";
import { Fixtures } from "@/db/testing/fixtures";
import { ConflictError } from "@/lib/errors";
import { toRangeLiteral, type Period } from "./period";
import { sqlStateOf, SQLSTATE } from "./policy";
import {
  blockSlot,
  confirmHold,
  getAvailableQty,
  holdSlots,
  releaseExpiredHolds,
  reschedulePeriod,
} from "./service";

const fixtures = new Fixtures();
afterEach(async () => {
  await fixtures.cleanup();
});

const JAN = (day: number, hour = 0): Date => new Date(Date.UTC(2026, 0, day, hour));
const period = (fromDay: number, toDay: number): Period => ({ start: JAN(fromDay), end: JAN(toDay) });

describe("availability service — DB-enforced guarantees", () => {
  it("A1: an item with quantity 3 serves three concurrent renters for the same period", async () => {
    const itemId = await fixtures.createItem({ quantity: 3 });
    const window = period(1, 5);

    for (let i = 0; i < 3; i++) {
      const held = await holdSlots(db, { requests: [{ itemId, qty: 1, period: window }] });
      expect(held).toHaveLength(1);
    }

    expect(await getAvailableQty(db, { itemId, period: window })).toBe(0);
    await expect(
      holdSlots(db, { requests: [{ itemId, qty: 1, period: window }] }),
    ).rejects.toThrow(ConflictError);
  });

  it("A1: the exclusion constraint blocks a duplicate slot even via raw SQL", async () => {
    const itemId = await fixtures.createItem({ quantity: 1 });
    const window = period(1, 5);
    await holdSlots(db, { requests: [{ itemId, qty: 1, period: window }] });

    // Bypassing the service entirely — this is the admin-override path from review A12.
    const failure = await db
      .insert(reservation)
      .values({
        itemId,
        slotIndex: 0,
        state: "confirmed",
        period: toRangeLiteral(period(2, 4)),
      })
      .catch((error: unknown) => error);

    expect(sqlStateOf(failure)).toBe(SQLSTATE.EXCLUSION_VIOLATION);
  });

  it("A3: back-to-back rentals on the same slot are accepted by the DB", async () => {
    const itemId = await fixtures.createItem({ quantity: 1 });

    await holdSlots(db, { requests: [{ itemId, qty: 1, period: period(1, 3) }] });
    const second = await holdSlots(db, { requests: [{ itemId, qty: 1, period: period(3, 5) }] });

    expect(second).toHaveLength(1);
    expect(second[0].slotIndex).toBe(0);
  });

  it("A3: the DB rejects an inclusive upper bound outright", async () => {
    const itemId = await fixtures.createItem({ quantity: 1 });

    const failure = await db
      .execute(
        sql`INSERT INTO reservation (id, item_id, slot_index, state, period)
            VALUES ('probe-inclusive', ${itemId}, 0, 'hold',
                    '[2026-01-01 00:00+00,2026-01-05 00:00+00]'::tstzrange)`,
      )
      .catch((error: unknown) => error);

    // 23514 = check_violation, i.e. reservation_period_halfopen did its job.
    expect(sqlStateOf(failure)).toBe("23514");
  });

  it("A8: an expired hold neither blocks availability nor survives the next checkout", async () => {
    const itemId = await fixtures.createItem({ quantity: 1 });
    const window = period(1, 5);

    const [held] = await holdSlots(db, { requests: [{ itemId, qty: 1, period: window }] });
    // Force the hold past its TTL without waiting two hours.
    await db
      .update(reservation)
      .set({ expiresAt: new Date(Date.now() - 60_000) })
      .where(eq(reservation.id, held.id));

    expect(await getAvailableQty(db, { itemId, period: window })).toBe(1);

    // The next checkout self-heals it rather than waiting for the cron.
    const second = await holdSlots(db, { requests: [{ itemId, qty: 1, period: window }] });
    expect(second).toHaveLength(1);

    const [stale] = await db.select().from(reservation).where(eq(reservation.id, held.id));
    expect(stale.state).toBe("released");
  });

  it("A8: the cron leaves holds inside the grace window alone", async () => {
    const itemId = await fixtures.createItem({ quantity: 1 });
    const [held] = await holdSlots(db, { requests: [{ itemId, qty: 1, period: period(1, 5) }] });

    await db
      .update(reservation)
      .set({ expiresAt: new Date(Date.now() - 60_000) })
      .where(eq(reservation.id, held.id));

    expect(await releaseExpiredHolds(db, { graceMinutes: 5 })).toBe(0);
    expect(await releaseExpiredHolds(db, { graceMinutes: 0 })).toBeGreaterThanOrEqual(1);
  });

  it("A5: a reschedule colliding with another booking raises ConflictError, not a raw 500", async () => {
    const itemId = await fixtures.createItem({ quantity: 1 });

    const [first] = await holdSlots(db, { requests: [{ itemId, qty: 1, period: period(1, 3) }] });
    await holdSlots(db, { requests: [{ itemId, qty: 1, period: period(10, 12) }] });

    // Slot 0 is taken for 10-12 Jan; moving the first booking there must be refused cleanly.
    const failure = await reschedulePeriod(db, {
      reservationId: first.id,
      period: period(10, 12),
    }).catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(ConflictError);
    expect((failure as ConflictError).code).toBe("CONFLICT");
  });

  it("A5: a reschedule into free time succeeds and moves the period", async () => {
    const itemId = await fixtures.createItem({ quantity: 1 });
    const [held] = await holdSlots(db, { requests: [{ itemId, qty: 1, period: period(1, 3) }] });

    await reschedulePeriod(db, { reservationId: held.id, period: period(20, 22) });

    expect(await getAvailableQty(db, { itemId, period: period(1, 3) })).toBe(1);
    expect(await getAvailableQty(db, { itemId, period: period(20, 22) })).toBe(0);
  });

  it("A7: confirming a hold that the cron already released re-acquires the slot", async () => {
    const itemId = await fixtures.createItem({ quantity: 1 });
    const window = period(1, 5);
    const [held] = await holdSlots(db, { requests: [{ itemId, qty: 1, period: window }] });

    // The cron wins the race, then the payment webhook lands.
    await db.update(reservation).set({ state: "released" }).where(eq(reservation.id, held.id));

    // No orderLineId: `reservation.order_line_id` is a real FK since H6, and re-acquisition
    // is what this test is about — binding to an order line is exercised in modules/payment.
    const outcome = await confirmHold(db, { reservationId: held.id });
    expect(outcome.status).toBe("reacquired");
    expect(await getAvailableQty(db, { itemId, period: window })).toBe(0);
  });

  it("A7: if someone else took the slot meanwhile, the payment is reported as lost, not silently OK", async () => {
    const itemId = await fixtures.createItem({ quantity: 1 });
    const window = period(1, 5);
    const [held] = await holdSlots(db, { requests: [{ itemId, qty: 1, period: window }] });

    await db.update(reservation).set({ state: "released" }).where(eq(reservation.id, held.id));
    // A different renter grabs the freed slot before the webhook arrives.
    await holdSlots(db, { requests: [{ itemId, qty: 1, period: window }] });

    const outcome = await confirmHold(db, { reservationId: held.id });
    expect(outcome.status).toBe("lost");
  });

  it("A7: a redelivered webhook for an already-confirmed hold is idempotent", async () => {
    const itemId = await fixtures.createItem({ quantity: 1 });
    const [held] = await holdSlots(db, { requests: [{ itemId, qty: 1, period: period(1, 5) }] });

    const first = await confirmHold(db, { reservationId: held.id });
    const second = await confirmHold(db, { reservationId: held.id });

    expect(first.status).toBe("confirmed");
    expect(second.status).toBe("confirmed");

    const rows = await db
      .select()
      .from(reservation)
      .where(and(eq(reservation.itemId, itemId), eq(reservation.state, "confirmed")));
    expect(rows).toHaveLength(1);
  });

  it("race: two parallel checkouts for the last slot — one wins, no double booking", async () => {
    const itemId = await fixtures.createItem({ quantity: 1 });
    const window = period(1, 5);

    const results = await Promise.allSettled([
      holdSlots(db, { requests: [{ itemId, qty: 1, period: window }] }),
      holdSlots(db, { requests: [{ itemId, qty: 1, period: window }] }),
    ]);

    const fulfilled = results.filter((r) => r.status === "fulfilled");
    const rejected = results.filter((r) => r.status === "rejected");

    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect((rejected[0] as PromiseRejectedResult).reason).toBeInstanceOf(ConflictError);

    const active = await db
      .select()
      .from(reservation)
      .where(and(eq(reservation.itemId, itemId), eq(reservation.state, "hold")));
    expect(active).toHaveLength(1);
  });

  it("A9: combine-delivery checkouts touching the same items in crossing order both succeed", async () => {
    const itemA = await fixtures.createItem({ quantity: 1 });
    const itemB = await fixtures.createItem({ quantity: 1 });
    const first = period(1, 3);
    const second = period(10, 12);

    // Requests are supplied in opposite orders; deterministic sorting normalises them so
    // both transactions acquire locks in the same sequence and never deadlock.
    const results = await Promise.allSettled([
      holdSlots(db, {
        requests: [
          { itemId: itemA, qty: 1, period: first },
          { itemId: itemB, qty: 1, period: first },
        ],
      }),
      holdSlots(db, {
        requests: [
          { itemId: itemB, qty: 1, period: second },
          { itemId: itemA, qty: 1, period: second },
        ],
      }),
    ]);

    for (const result of results) {
      if (result.status === "rejected") throw result.reason;
      expect(result.value).toHaveLength(2);
    }
  });

  it("A9: a combine-delivery checkout rolls back entirely when one line is unavailable", async () => {
    const itemA = await fixtures.createItem({ quantity: 1 });
    const itemB = await fixtures.createItem({ quantity: 1 });
    const window = period(1, 5);

    await holdSlots(db, { requests: [{ itemId: itemB, qty: 1, period: window }] });

    await expect(
      holdSlots(db, {
        requests: [
          { itemId: itemA, qty: 1, period: window },
          { itemId: itemB, qty: 1, period: window },
        ],
      }),
    ).rejects.toThrow(ConflictError);

    // itemA must not keep a stray hold from the failed transaction.
    expect(await getAvailableQty(db, { itemId: itemA, period: window })).toBe(1);
  });

  it("A11: a blocked slot removes capacity for its window only", async () => {
    const itemId = await fixtures.createItem({ quantity: 2 });

    await blockSlot(db, { itemId, slotIndex: 0, period: period(1, 10) });

    expect(await getAvailableQty(db, { itemId, period: period(2, 4) })).toBe(1);
    expect(await getAvailableQty(db, { itemId, period: period(20, 22) })).toBe(2);
  });
});
