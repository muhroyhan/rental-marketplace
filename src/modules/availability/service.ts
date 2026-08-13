import { and, eq, inArray, isNull, lte, sql } from "drizzle-orm";
import type { Database, Executor, Tx } from "@/db/executor";
import { reservation } from "@/db/schema/availability";
import { item } from "@/db/schema/catalog";
import { ConflictError, NotFoundError, ValidationError } from "@/lib/errors";
import { addHours } from "@/lib/time";
import {
  allocateSlots,
  classifyDbError,
  classifyExhaustion,
  computeFreeSlots,
  computeRetryDelayMs,
  RETRY_POLICY,
  sortRequestsDeterministically,
  type ReservationLike,
  type SlotRequest,
} from "./policy";
import { fromRangeLiteral, toRangeLiteral, type Period } from "./period";

/** Plan §5 — matches the `awaitingPayment` auto-cancel window. */
export const HOLD_TTL_HOURS = 2;

const ACTIVE_STATES = ["hold", "confirmed", "blocked"] as const;

/**
 * Run `fn` in a SERIALIZABLE transaction, retrying only the failures that retrying can fix.
 *
 * ## What may live inside `fn` (review B2)
 *
 * DB work ONLY. `fn` is re-executed from the top on every retry, so any external call
 * inside it happens again: a Midtrans Snap token created here would be created twice and
 * the renter could pay twice, with the ledger only aware of one. Create payment intents,
 * book couriers, and send notifications AFTER this resolves — or, if that is impossible,
 * behind an idempotency key derived from stable data (cart id + version), never from the
 * attempt number.
 *
 * Retry classification is in `policy.classifyDbError`: 40001/40P01 retry, 23P01/23505
 * become ConflictError immediately, everything else propagates untouched.
 */
export async function withSerializableRetry<T>(
  db: Database,
  fn: (tx: Tx) => Promise<T>,
  options: { random?: () => number; sleep?: (ms: number) => Promise<void> } = {},
): Promise<T> {
  const random = options.random ?? Math.random;
  const sleep =
    options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));

  let lastError: unknown;

  for (let attempt = 0; attempt < RETRY_POLICY.maxAttempts; attempt++) {
    try {
      return await db.transaction(fn, { isolationLevel: "serializable" });
    } catch (error) {
      const action = classifyDbError(error);

      if (action === "conflict") {
        throw new ConflictError("Periode tersebut sudah tidak tersedia", error);
      }
      if (action === "rethrow") {
        throw error;
      }

      lastError = error;
      if (attempt < RETRY_POLICY.maxAttempts - 1) {
        await sleep(computeRetryDelayMs(attempt, random));
      }
    }
  }

  throw new ConflictError(
    `Gagal mengamankan ketersediaan setelah ${RETRY_POLICY.maxAttempts} percobaan`,
    lastError,
  );
}

async function loadReservations(tx: Tx, itemId: string): Promise<ReservationLike[]> {
  const rows = await tx
    .select({
      slotIndex: reservation.slotIndex,
      state: reservation.state,
      period: reservation.period,
      expiresAt: reservation.expiresAt,
    })
    .from(reservation)
    .where(and(eq(reservation.itemId, itemId), inArray(reservation.state, [...ACTIVE_STATES])));

  return rows.map((row) => ({
    slotIndex: row.slotIndex,
    state: row.state,
    period: fromRangeLiteral(row.period),
    expiresAt: row.expiresAt,
  }));
}

/**
 * Release expired holds for one item (review A8).
 *
 * The exclusion constraint's predicate is `state IN (...)` and cannot consult `now()`,
 * so an expired hold keeps blocking until someone clears it. Doing that here — scoped to
 * the item being booked, inside the caller's transaction — means inventory frees up the
 * moment anyone looks at it, instead of sitting dead for up to a cron interval.
 */
async function releaseExpiredHoldsForItem(tx: Tx, itemId: string, now: Date): Promise<void> {
  await tx
    .update(reservation)
    .set({ state: "released", updatedAt: now })
    .where(
      and(
        eq(reservation.itemId, itemId),
        eq(reservation.state, "hold"),
        lte(reservation.expiresAt, now),
      ),
    );
}

export type HeldReservation = {
  id: string;
  itemId: string;
  slotIndex: number;
  /** Echoed back from the request so the caller can map reservations to their source line. */
  cartLineId?: string;
};

export type HoldSlotsInput = {
  requests: readonly SlotRequest[];
  /**
   * When the holds die. Fase 5 passes `payment_intent.expires_at` so the hold and the
   * order's payment deadline are the SAME instant rather than two independently computed
   * `now() + 2h` values that drift apart (review D2). Defaults to the plan §5 window.
   */
  expiresAt?: Date;
  now?: Date;
};

/**
 * Take holds for every request. Assumes the caller owns the transaction (review A1).
 *
 * Requests and slots are both processed in a deterministic order so that concurrent
 * combine-delivery checkouts acquire locks in the same sequence (review A9).
 */
export async function doHoldSlots(tx: Tx, input: HoldSlotsInput): Promise<HeldReservation[]> {
  const now = input.now ?? new Date();
  const expiresAt = input.expiresAt ?? addHours(now, HOLD_TTL_HOURS);
  const ordered = sortRequestsDeterministically(input.requests);

  const held: HeldReservation[] = [];

  for (const request of ordered) {
    await releaseExpiredHoldsForItem(tx, request.itemId, now);

    const [itemRow] = await tx
      .select({ quantity: item.quantity })
      .from(item)
      .where(eq(item.id, request.itemId));
    if (!itemRow) throw new NotFoundError("item", request.itemId);

    const reservations = await loadReservations(tx, request.itemId);
    const freeSlots = computeFreeSlots({
      quantity: itemRow.quantity,
      reservations,
      period: request.period,
      now,
    });

    const slots = allocateSlots(freeSlots, request.qty);
    if (slots === null) {
      throw new ConflictError(
        `Stok tidak cukup untuk item ${request.itemId}: diminta ${request.qty}, tersedia ${freeSlots.length}`,
      );
    }

    for (const slotIndex of slots) {
      const [row] = await tx
        .insert(reservation)
        .values({
          itemId: request.itemId,
          slotIndex,
          // Carried on the request itself, not looked up in a map keyed by itemId — two
          // cart lines for the same item at different periods used to collide (review F2).
          cartLineId: request.cartLineId,
          state: "hold",
          period: toRangeLiteral(request.period),
          expiresAt,
        })
        .returning({ id: reservation.id });

      held.push({ id: row.id, itemId: request.itemId, slotIndex, cartLineId: request.cartLineId });
    }
  }

  return held;
}

/** Standalone entry point: opens its own SERIALIZABLE transaction and owns the retry. */
export async function holdSlots(
  db: Database,
  input: HoldSlotsInput,
  options: { random?: () => number; sleep?: (ms: number) => Promise<void> } = {},
): Promise<HeldReservation[]> {
  return withSerializableRetry(db, (tx) => doHoldSlots(tx, input), options);
}

export type ConfirmOutcome =
  | { status: "confirmed"; reservationId: string }
  | { status: "reacquired"; reservationId: string }
  | { status: "lost" };

/**
 * Promote a hold to `confirmed` after the gateway reports success (review A7).
 *
 * The cron and the webhook race: if `expire-availability-holds` releases the hold in the
 * seconds before the webhook lands, a blind UPDATE touches zero rows and — if the caller
 * trusts it — leaves a PAID order with no inventory. So: check the row count, and when it
 * is zero try to take the slot back. If the exclusion constraint refuses, the unit is
 * genuinely gone and the caller must run the compensating refund. Plan §7.1 already
 * defines that payout ("system auto-cancel -> refund 100%"); this is its trigger.
 */
export async function doConfirmHold(
  tx: Tx,
  input: { reservationId: string; orderLineId?: string; now?: Date },
): Promise<ConfirmOutcome> {
  const now = input.now ?? new Date();

  {
    const promoted = await tx
      .update(reservation)
      .set({ state: "confirmed", expiresAt: null, orderLineId: input.orderLineId, updatedAt: now })
      .where(and(eq(reservation.id, input.reservationId), eq(reservation.state, "hold")))
      .returning({ id: reservation.id });

    if (promoted.length > 0) {
      return { status: "confirmed", reservationId: promoted[0].id };
    }

    const [existing] = await tx
      .select()
      .from(reservation)
      .where(eq(reservation.id, input.reservationId));
    if (!existing) throw new NotFoundError("reservation", input.reservationId);

    // Already confirmed by an earlier delivery of the same webhook — idempotent success.
    if (existing.state === "confirmed") {
      return { status: "confirmed", reservationId: existing.id };
    }

    try {
      // SAVEPOINT, not a bare try/catch: a failed statement aborts the whole Postgres
      // transaction, so without a savepoint to roll back to we could not return a value
      // here at all — the outer COMMIT would surface the exclusion violation regardless.
      const reacquiredId = await tx.transaction(async (sp) => {
        const [row] = await sp
          .insert(reservation)
          .values({
            itemId: existing.itemId,
            slotIndex: existing.slotIndex,
            orderLineId: input.orderLineId ?? existing.orderLineId,
            cartLineId: existing.cartLineId,
            state: "confirmed",
            period: existing.period,
          })
          .returning({ id: reservation.id });
        return row.id;
      });

      return { status: "reacquired", reservationId: reacquiredId };
    } catch (error) {
      if (classifyDbError(error) === "conflict") {
        // Someone else took the slot in the gap. Caller must refund 100% (plan §7.1).
        return { status: "lost" };
      }
      throw error;
    }
  }
}

/** Standalone entry point: opens its own SERIALIZABLE transaction and owns the retry. */
export async function confirmHold(
  db: Database,
  input: { reservationId: string; orderLineId?: string; now?: Date },
): Promise<ConfirmOutcome> {
  return withSerializableRetry(db, (tx) => doConfirmHold(tx, input));
}

/**
 * Backstop for holds nobody looked at; the real work happens in `holdSlots` (review A8).
 *
 * **G1** — reschedule target holds are excluded. This job only knows how to free a
 * reservation; it has no idea a `reschedule_request` is pointing at one, so sweeping it
 * here would leave that request `pending` forever against inventory that has already been
 * handed to someone else. `expire-reschedule-requests` owns both halves and releases them
 * together.
 */
export async function releaseExpiredHolds(
  db: Database,
  options: { now?: Date; graceMinutes?: number } = {},
): Promise<number> {
  const now = options.now ?? new Date();
  // Grace window keeps the cron from stealing a hold whose webhook is already in flight.
  const cutoff = new Date(now.getTime() - (options.graceMinutes ?? 5) * 60 * 1000);

  const released = await db
    .update(reservation)
    .set({ state: "released", updatedAt: now })
    .where(
      and(
        eq(reservation.state, "hold"),
        lte(reservation.expiresAt, cutoff),
        isNull(reservation.rescheduleRequestId),
      ),
    )
    .returning({ id: reservation.id });

  return released.length;
}

/** Reschedule in place. A collision surfaces as 23P01 -> ConflictError, never a 500 (review A5). */
export async function doReschedulePeriod(
  tx: Tx,
  input: { reservationId: string; period: Period; now?: Date },
): Promise<void> {
  const now = input.now ?? new Date();

  const updated = await tx
    .update(reservation)
    .set({ period: toRangeLiteral(input.period), updatedAt: now })
    .where(
      and(
        eq(reservation.id, input.reservationId),
        inArray(reservation.state, ["hold", "confirmed"]),
      ),
    )
    .returning({ id: reservation.id });

  if (updated.length === 0) {
    throw new NotFoundError("active reservation", input.reservationId);
  }
}

/** Standalone entry point: opens its own SERIALIZABLE transaction and owns the retry. */
export async function reschedulePeriod(
  db: Database,
  input: { reservationId: string; period: Period; now?: Date },
): Promise<void> {
  await withSerializableRetry(db, (tx) => doReschedulePeriod(tx, input));
}

// ---------------------------------------------------------------------------
// Fase 9 — reschedule inventory (A1, A2, A3, E2)
// ---------------------------------------------------------------------------

/** The line's own live reservations, which a reschedule moves as ONE set (A1). */
export async function loadLineReservations(
  executor: Executor,
  orderLineId: string,
): Promise<{ id: string; slotIndex: number; period: Period }[]> {
  const rows = await executor
    .select({ id: reservation.id, slotIndex: reservation.slotIndex, period: reservation.period })
    .from(reservation)
    .where(
      and(
        eq(reservation.orderLineId, orderLineId),
        isNull(reservation.rescheduleRequestId),
        inArray(reservation.state, ["hold", "confirmed"]),
      ),
    )
    .orderBy(reservation.slotIndex);

  return rows.map((row) => ({
    id: row.id,
    slotIndex: row.slotIndex,
    period: fromRangeLiteral(row.period),
  }));
}

/**
 * Take the target-period hold for a reschedule request (E2 / A6 Fase 3).
 *
 * The target is held BEFORE the vendor decides, not after. The alternative — update the
 * period at approval time — leaves the target unprotected for however long the vendor
 * takes, then fails `23P01` at the worst possible moment, with the renter possibly already
 * charged and no state in §9 able to hold that failure.
 *
 * **A2** — slots come from `allocateSlots`, never from the line's current `slot_index`.
 * `slot_index` is an allocation artefact, not a physical unit identity, and pinning it
 * rejects reschedules into periods where the item demonstrably has a free unit.
 * **A3** — expired holds are swept first, exactly as `doHoldSlots` does, so the two paths
 * answer the same availability question the same way.
 *
 * `sameSlotsAs` pins the allocation deliberately for the `extend` path: an extension must
 * continue on the units the rental is already using, and no other slot could serve a
 * contiguous rental anyway.
 */
export async function doHoldRescheduleTarget(
  tx: Tx,
  input: {
    rescheduleRequestId: string;
    orderLineId: string;
    itemId: string;
    qty: number;
    period: Period;
    expiresAt: Date;
    /** `extend`: reuse the line's existing slots rather than allocating fresh ones. */
    sameSlotsAs?: readonly number[];
    now?: Date;
  },
): Promise<HeldReservation[]> {
  const now = input.now ?? new Date();

  await releaseExpiredHoldsForItem(tx, input.itemId, now); // A3

  let slots: number[] | null;
  if (input.sameSlotsAs) {
    slots = [...input.sameSlotsAs];
  } else {
    const [itemRow] = await tx
      .select({ quantity: item.quantity })
      .from(item)
      .where(eq(item.id, input.itemId));
    if (!itemRow) throw new NotFoundError("item", input.itemId);

    const reservations = await loadReservations(tx, input.itemId);
    slots = allocateSlots(
      computeFreeSlots({ quantity: itemRow.quantity, reservations, period: input.period, now }),
      input.qty,
    );
  }

  if (slots === null || slots.length !== input.qty) {
    throw new ConflictError(
      `Periode tujuan tidak tersedia untuk item ${input.itemId} (butuh ${input.qty} unit)`,
    );
  }

  const held: HeldReservation[] = [];
  for (const slotIndex of slots) {
    const [row] = await tx
      .insert(reservation)
      .values({
        itemId: input.itemId,
        slotIndex,
        // Carrying the LINE id is what makes every existing compensation path sweep this
        // hold for free when the line dies (G2) — `doCompensateOrderLine` already releases
        // `WHERE order_line_id = X`. The request id marks it so `expire-availability-holds`
        // leaves it alone (G1/I4).
        orderLineId: input.orderLineId,
        rescheduleRequestId: input.rescheduleRequestId,
        state: "hold",
        period: toRangeLiteral(input.period),
        expiresAt: input.expiresAt,
      })
      .returning({ id: reservation.id });

    held.push({ id: row.id, itemId: input.itemId, slotIndex });
  }

  return held;
}

/**
 * Commit a reschedule's inventory: the line stops occupying its old period and starts
 * occupying the new one, as one atomic set (A1).
 *
 * Statement ORDER carries the correctness here, because `reservation_no_overlap` is
 * IMMEDIATE — it judges every statement, not just the commit. Releasing first means the
 * rows being vacated have already dropped out of the constraint's `WHERE state IN (...)`
 * predicate by the time the new period is written, so a target that legitimately touches
 * the old one cannot collide with inventory the line itself is giving up.
 *
 * - `extend`: release the delta holds, then widen the original rows in place. Safe by the
 *   probe in review §A — an UPDATE never conflicts with its own prior version.
 * - `reschedule`: release the old rows, then promote the target holds to `confirmed`.
 */
export async function doApplyRescheduleReservations(
  tx: Tx,
  input: {
    rescheduleRequestId: string;
    orderLineId: string;
    kind: "reschedule" | "extend";
    newPeriod: Period;
    now?: Date;
  },
): Promise<void> {
  const now = input.now ?? new Date();

  const targetHolds = await tx
    .select({ id: reservation.id })
    .from(reservation)
    .where(
      and(
        eq(reservation.rescheduleRequestId, input.rescheduleRequestId),
        inArray(reservation.state, ["hold", "confirmed"]),
      ),
    );

  if (input.kind === "extend") {
    // The delta holds have done their job — they reserved the added tail while the vendor
    // decided. Release them BEFORE widening, or the widened range overlaps them.
    if (targetHolds.length > 0) {
      await tx
        .update(reservation)
        .set({ state: "released", updatedAt: now })
        .where(
          inArray(
            reservation.id,
            targetHolds.map((row) => row.id),
          ),
        );
    }

    await tx
      .update(reservation)
      .set({ period: toRangeLiteral(input.newPeriod), updatedAt: now })
      .where(
        and(
          eq(reservation.orderLineId, input.orderLineId),
          isNull(reservation.rescheduleRequestId),
          inArray(reservation.state, ["hold", "confirmed"]),
        ),
      );
    return;
  }

  await tx
    .update(reservation)
    .set({ state: "released", updatedAt: now })
    .where(
      and(
        eq(reservation.orderLineId, input.orderLineId),
        isNull(reservation.rescheduleRequestId),
        inArray(reservation.state, ["hold", "confirmed"]),
      ),
    );

  if (targetHolds.length === 0) {
    throw new ConflictError("Reservasi tujuan reschedule sudah tidak ada");
  }

  await tx
    .update(reservation)
    .set({ state: "confirmed", expiresAt: null, rescheduleRequestId: null, updatedAt: now })
    .where(
      inArray(
        reservation.id,
        targetHolds.map((row) => row.id),
      ),
    );
}

/** Give up a reschedule's target hold — vendor declined, request expired, or line died. */
export async function doReleaseRescheduleTarget(
  tx: Tx,
  rescheduleRequestId: string,
  now: Date = new Date(),
): Promise<void> {
  await tx
    .update(reservation)
    .set({ state: "released", updatedAt: now })
    .where(
      and(
        eq(reservation.rescheduleRequestId, rescheduleRequestId),
        inArray(reservation.state, ["hold", "confirmed"]),
      ),
    );
}

/**
 * Admin maintenance/damage window — the A11 replacement for `outstanding_quantity`.
 *
 * `slot_index >= 0` is a DB CHECK (migration 0001), but nothing bounded the upper end: a
 * vendor could block slot 99 on a 1-unit item and the insert would silently succeed, since
 * `item.quantity` lives in a different table a GiST exclusion constraint can't reference.
 * `block-slot-form.tsx` only enforces `max={quantity - 1}` in the browser, which is
 * trivially bypassed — so the real bound belongs here.
 */
export async function doBlockSlot(
  tx: Tx,
  input: { itemId: string; slotIndex: number; period: Period },
): Promise<string> {
  const [itemRow] = await tx.select({ quantity: item.quantity }).from(item).where(eq(item.id, input.itemId));
  if (!itemRow) throw new NotFoundError("item", input.itemId);
  if (input.slotIndex >= itemRow.quantity) {
    throw new ValidationError(`Slot index harus di bawah ${itemRow.quantity}`);
  }

  const [row] = await tx
    .insert(reservation)
    .values({
      itemId: input.itemId,
      slotIndex: input.slotIndex,
      state: "blocked",
      period: toRangeLiteral(input.period),
    })
    .returning({ id: reservation.id });
  return row.id;
}

/** Standalone entry point: opens its own SERIALIZABLE transaction and owns the retry. */
export async function blockSlot(
  db: Database,
  input: { itemId: string; slotIndex: number; period: Period },
): Promise<string> {
  return withSerializableRetry(db, (tx) => doBlockSlot(tx, input));
}

/** Read-only: safe under either the pool or an open transaction. */
export async function getAvailableQty(
  executor: Executor,
  input: { itemId: string; period: Period; now?: Date },
): Promise<number> {
  const now = input.now ?? new Date();

  const [itemRow] = await executor
    .select({ quantity: item.quantity })
    .from(item)
    .where(eq(item.id, input.itemId));
  if (!itemRow) throw new NotFoundError("item", input.itemId);

  const rows = await executor
    .select({
      slotIndex: reservation.slotIndex,
      state: reservation.state,
      period: reservation.period,
      expiresAt: reservation.expiresAt,
    })
    .from(reservation)
    .where(
      and(
        eq(reservation.itemId, input.itemId),
        inArray(reservation.state, [...ACTIVE_STATES]),
        sql`${reservation.period} && ${toRangeLiteral(input.period)}::tstzrange`,
      ),
    );

  return computeFreeSlots({
    quantity: itemRow.quantity,
    reservations: rows.map((row) => ({
      slotIndex: row.slotIndex,
      state: row.state,
      period: fromRangeLiteral(row.period),
      expiresAt: row.expiresAt,
    })),
    period: input.period,
    now,
  }).length;
}

export { classifyExhaustion };
