import { and, desc, eq, inArray, lte } from "drizzle-orm";
import type { Database, Executor, Tx } from "@/db/executor";
import { order, orderLine, rescheduleRequest } from "@/db/schema/order";
import { paymentIntent } from "@/db/schema/payment";
import { itemRentalPrice, store } from "@/db/schema/catalog";
import { ConflictError, NotFoundError, UnauthorizedError, ValidationError } from "@/lib/errors";
import type { Rupiah } from "@/lib/money";
import { addHours } from "@/lib/time";
import {
  fromRangeLiteral,
  periodsOverlap,
  toRangeLiteral,
  type Period,
} from "@/modules/availability/period";
import {
  doApplyRescheduleReservations,
  doHoldRescheduleTarget,
  doReleaseRescheduleTarget,
  loadLineReservations,
  withSerializableRetry,
} from "@/modules/availability/service";
import { sqlStateOf, SQLSTATE } from "@/modules/availability/policy";
import { repriceLineForPeriod, type RepricedLine } from "@/modules/pricing/policy";
import { postLedgerTransaction } from "@/modules/ledger/service";
import { settleDebtFromBalance } from "@/modules/payment/debt";
import { clampRefund } from "@/modules/refund/policy";
import {
  notifyRescheduleDecided,
  notifyRescheduleRequested,
} from "@/modules/notification/events";
import { AUTO_CANCEL_RULES } from "./auto-cancel";
import type { OrderLineStatus } from "./policy";

/**
 * Fase 9 — reschedule and extend.
 *
 * Two operations, never one function with a flag (F2). They disagree about almost
 * everything that matters: whether `period.start` may move, whether a shipment already
 * exists, whether `overdue-handler` is in play, and which slots the inventory may live on.
 *
 * The line's own `status` never changes while a request is in flight (E1, option b). All
 * reschedule state lives in `reschedule_request`, so `TRANSITIONS` gains no edges, every
 * §9 deadline keeps running against the line, and a line can never become immune to
 * auto-cancel by sitting in a status the matrix has no row for.
 */

export type RescheduleKind = "reschedule" | "extend";

/** F2 — which statuses each operation may be requested from. */
const RESCHEDULABLE_STATUSES: readonly OrderLineStatus[] = [
  "awaitingConfirmation",
  "waitingForDelivery",
  "waitingForPickup",
];

/**
 * `outForDelivery` is included: the courier is moving but the rental has not started, so
 * pushing the END out is still just arithmetic. `awaitingPayment` is in NEITHER list —
 * nothing has been captured to compute a difference against, and cancelling an unpaid
 * order to rebook is strictly simpler.
 */
const EXTENDABLE_STATUSES: readonly OrderLineStatus[] = ["renting", "outForDelivery"];

/** How long a vendor has to decide before the target period is given back (E2/G1). */
export const RESCHEDULE_DECISION_TTL_HOURS = 24;

export type RescheduleQuote = {
  repriced: RepricedLine;
  /** Signed. Positive = renter owes more, negative = renter is owed a credit. */
  priceDelta: Rupiah;
};

/**
 * What a reschedule would cost, off the line's frozen basis.
 *
 * Deposit and delivery are deliberately absent (B3): the deposit is `item.deposit × qty`
 * and has no duration term, and the delivery fee was quoted for a trip that still happens
 * exactly once. Promo is absent too (C1/C2) — the frozen discount is never re-derived,
 * re-allocated, or re-validated by a reschedule, so the difference is computed on GROSS
 * rent and the renter pays full price for any added days.
 */
export function quoteReschedule(input: {
  line: {
    unitPrice: Rupiah;
    billingUnitHours: number;
    qty: number;
    vendorFeeRate: number;
    renterFeeRate: number;
    rentSubtotal: Rupiah;
    renterFee: Rupiah;
  };
  newPeriod: Period;
  currentTiers?: readonly { minDurationHours: number; maxDurationHours: number | null; billingUnitHours: number; pricePerUnit: Rupiah }[];
}): RescheduleQuote {
  const repriced = repriceLineForPeriod({
    basis: {
      unitPrice: input.line.unitPrice,
      billingUnitHours: input.line.billingUnitHours,
      qty: input.line.qty,
      vendorFeeRate: input.line.vendorFeeRate,
      renterFeeRate: input.line.renterFeeRate,
    },
    newPeriod: input.newPeriod,
    currentTiers: input.currentTiers,
  });

  const priceDelta =
    repriced.rentSubtotal + repriced.renterFee - (input.line.rentSubtotal + input.line.renterFee);

  return { repriced, priceDelta };
}

type OrderLineRow = typeof orderLine.$inferSelect;

async function loadLineForRenter(
  tx: Tx,
  orderLineId: string,
  renterId: string,
): Promise<OrderLineRow> {
  const [line] = await tx.select().from(orderLine).where(eq(orderLine.id, orderLineId));
  if (!line) throw new NotFoundError("orderLine", orderLineId);

  const [orderRow] = await tx
    .select({ renterId: order.renterId })
    .from(order)
    .where(eq(order.id, line.orderId));
  if (!orderRow) throw new NotFoundError("order", line.orderId);
  if (orderRow.renterId !== renterId) {
    throw new UnauthorizedError("Order line ini bukan milik renter ini");
  }

  return line;
}

async function loadCurrentTiers(tx: Tx, itemId: string) {
  return tx
    .select({
      minDurationHours: itemRentalPrice.minDurationHours,
      maxDurationHours: itemRentalPrice.maxDurationHours,
      billingUnitHours: itemRentalPrice.billingUnitHours,
      pricePerUnit: itemRentalPrice.pricePerUnit,
    })
    .from(itemRentalPrice)
    .where(eq(itemRentalPrice.itemId, itemId));
}

/**
 * Validate the target period for the operation being asked for.
 *
 * **F3** — an extension may never reach backwards. A rental that ended two days ago has
 * already been charged two daily late fees, keyed `late_fee:{lineId}:{jakartaDate}`;
 * turning those days into paid rental would bill the renter twice for the same day under
 * two names, and the idempotency key would block correcting it through the same path.
 *
 * **G3** — a reschedule may not land so close to now that the line is instantly past its
 * own dispatch deadline. The window comes from the §9 matrix the line will actually be
 * judged by, not a fresh constant.
 *
 * Overlapping date moves are refused outright. A move whose target touches the period the
 * line already occupies cannot take a target hold without colliding with the line's own
 * confirmed inventory (and, at `quantity = 1`, no alternative slot exists), so it would
 * fail at the exclusion constraint at an arbitrary later moment instead of here. Extending
 * is the supported way to grow a booking in place.
 */
export function assertReschedulePeriod(input: {
  kind: RescheduleKind;
  current: Period;
  target: Period;
  bookingType: "instant" | "standard" | "delay";
  now: Date;
}): void {
  const { current, target, now } = input;

  if (target.end.getTime() <= target.start.getTime()) {
    throw new ValidationError("Periode tujuan tidak valid: akhir harus setelah mulai");
  }

  if (input.kind === "extend") {
    if (target.start.getTime() !== current.start.getTime()) {
      throw new ValidationError("Perpanjangan tidak boleh mengubah waktu mulai sewa");
    }
    if (target.end.getTime() <= current.end.getTime()) {
      throw new ValidationError("Perpanjangan harus memperpanjang akhir sewa");
    }
    // F3
    if (target.end.getTime() <= now.getTime()) {
      throw new ValidationError("Perpanjangan tidak boleh mundur ke masa lalu");
    }
    return;
  }

  if (periodsOverlap(current, target)) {
    throw new ValidationError(
      "Periode tujuan beririsan dengan periode saat ini — gunakan perpanjangan, atau pilih tanggal yang tidak beririsan",
    );
  }

  // G3
  const leadHours = AUTO_CANCEL_RULES.waitingForDelivery[input.bookingType].hours;
  if (target.start.getTime() <= addHours(now, leadHours).getTime()) {
    throw new ValidationError(
      `Periode tujuan terlalu dekat: butuh minimal ${leadHours} jam dari sekarang`,
    );
  }
}

export type RequestRescheduleResult = {
  rescheduleRequestId: string;
  priceDelta: Rupiah;
  repriced: RepricedLine;
};

/**
 * Renter asks. Takes the target hold immediately (E2/A6 Fase 3) and computes the frozen
 * quote — but moves NO money and touches neither the line's status nor its period.
 */
export async function requestReschedule(
  db: Database,
  input: {
    orderLineId: string;
    renterId: string;
    kind: RescheduleKind;
    newPeriod: Period;
    now?: Date;
  },
): Promise<RequestRescheduleResult> {
  const now = input.now ?? new Date();

  let result: RequestRescheduleResult;
  try {
    result = await doRequestReschedule(db, input, now);
  } catch (error) {
    // `reschedule_request_one_active` is the double-submit guard. `withSerializableRetry`
    // already turns a 23505 into a `ConflictError`, but into the one it raises for every
    // conflict — "periode tersebut sudah tidak tersedia", which is a lie here: the period is
    // fine, there is simply already a request in flight for this line. Named explicitly, the
    // same way `openDispute` and `requestWithdrawal` name theirs.
    if (sqlStateOf(error) === SQLSTATE.UNIQUE_VIOLATION) {
      throw new ConflictError("Sudah ada permintaan reschedule yang menunggu untuk order line ini");
    }
    throw error;
  }

  // After the commit (audit U1.12) — the request holds inventory and expires in 24h, so a
  // vendor who does not hear about it costs the renter the slot.
  await notifyRescheduleRequested(db, {
    rescheduleRequestId: result.rescheduleRequestId,
    orderLineId: input.orderLineId,
    kind: input.kind,
  });

  return result;
}

async function doRequestReschedule(
  db: Database,
  input: {
    orderLineId: string;
    renterId: string;
    kind: RescheduleKind;
    newPeriod: Period;
    now?: Date;
  },
  now: Date,
): Promise<RequestRescheduleResult> {
  return withSerializableRetry(db, async (tx) => {
    const line = await loadLineForRenter(tx, input.orderLineId, input.renterId);
    const allowed = input.kind === "extend" ? EXTENDABLE_STATUSES : RESCHEDULABLE_STATUSES;
    if (!allowed.includes(line.status)) {
      throw new ConflictError(
        `Status '${line.status}' tidak bisa di-${input.kind === "extend" ? "perpanjang" : "reschedule"}`,
      );
    }

    const current = fromRangeLiteral(line.period);
    assertReschedulePeriod({
      kind: input.kind,
      current,
      target: input.newPeriod,
      bookingType: line.bookingType,
      now,
    });

    const tiers = await loadCurrentTiers(tx, line.itemId);
    const quote = quoteReschedule({ line, newPeriod: input.newPeriod, currentTiers: tiers });

    const [request] = await tx
      .insert(rescheduleRequest)
      .values({
        orderLineId: line.id,
        kind: input.kind,
        state: "pending",
        requestedPeriod: toRangeLiteral(input.newPeriod),
        newUnitPrice: quote.repriced.unitPrice,
        newBillingUnits: quote.repriced.billingUnits,
        newRentSubtotal: quote.repriced.rentSubtotal,
        newRenterFee: quote.repriced.renterFee,
        newVendorFee: quote.repriced.vendorFee,
        priceDelta: quote.priceDelta,
        expiresAt: addHours(now, RESCHEDULE_DECISION_TTL_HOURS),
      })
      .returning({ id: rescheduleRequest.id });

    // `extend` pins the slots it already occupies and holds only the ADDED tail; a date
    // move allocates fresh slots for the whole target period (A2).
    if (input.kind === "extend") {
      const own = await loadLineReservations(tx, line.id);
      if (own.length === 0) throw new ConflictError("Order line ini tidak punya reservasi aktif");

      await doHoldRescheduleTarget(tx, {
        rescheduleRequestId: request.id,
        orderLineId: line.id,
        itemId: line.itemId,
        qty: own.length,
        period: { start: current.end, end: input.newPeriod.end },
        sameSlotsAs: own.map((row) => row.slotIndex),
        expiresAt: addHours(now, RESCHEDULE_DECISION_TTL_HOURS),
        now,
      });
    } else {
      await doHoldRescheduleTarget(tx, {
        rescheduleRequestId: request.id,
        orderLineId: line.id,
        itemId: line.itemId,
        qty: line.qty,
        period: input.newPeriod,
        expiresAt: addHours(now, RESCHEDULE_DECISION_TTL_HOURS),
        now,
      });
    }

    return {
      rescheduleRequestId: request.id,
      priceDelta: quote.priceDelta,
      repriced: quote.repriced,
    };
  });
}

async function assertVendorOwnsRequest(
  tx: Tx,
  rescheduleRequestId: string,
  vendorUserId: string,
): Promise<{ request: typeof rescheduleRequest.$inferSelect; line: OrderLineRow }> {
  const [request] = await tx
    .select()
    .from(rescheduleRequest)
    .where(eq(rescheduleRequest.id, rescheduleRequestId));
  if (!request) throw new NotFoundError("rescheduleRequest", rescheduleRequestId);

  const [line] = await tx.select().from(orderLine).where(eq(orderLine.id, request.orderLineId));
  if (!line) throw new NotFoundError("orderLine", request.orderLineId);

  const [storeRow] = await tx
    .select({ ownerId: store.ownerId })
    .from(store)
    .where(eq(store.id, line.storeId));
  if (!storeRow) throw new NotFoundError("store", line.storeId);
  if (storeRow.ownerId !== vendorUserId) {
    throw new UnauthorizedError("Vendor bukan pemilik toko untuk order line ini");
  }

  return { request, line };
}

export type DecideRescheduleResult =
  | { status: "declined" }
  | { status: "awaiting_payment"; paymentIntentId: string; amount: Rupiah }
  | { status: "applied"; credited: Rupiah };

/**
 * Vendor decides (E3: approval precedes payment).
 *
 * Approving something that costs nothing extra applies it immediately — there is nothing
 * to wait for, and leaving it in `awaitingPayment` with a zero-rupiah intent would invent
 * a state that can never be discharged. A shortening pays its credit here too, for the
 * same reason.
 */
export async function decideReschedule(
  db: Database,
  input: {
    rescheduleRequestId: string;
    vendorUserId: string;
    approve: boolean;
    now?: Date;
  },
): Promise<DecideRescheduleResult> {
  const now = input.now ?? new Date();

  // `orderLineId` is captured from inside the transaction rather than re-queried after it:
  // the request row is the only thing that knows which line this decision was about, and
  // re-reading it post-commit would race a concurrent expiry that nulls nothing but could
  // have been swept. One read, reused.
  let orderLineId: string | null = null;

  const result = await withSerializableRetry(db, async (tx) => {
    const { request, line } = await assertVendorOwnsRequest(
      tx,
      input.rescheduleRequestId,
      input.vendorUserId,
    );
    orderLineId = request.orderLineId;

    if (!input.approve) {
      const declined = await tx
        .update(rescheduleRequest)
        .set({ state: "declined", decidedByUserId: input.vendorUserId, decidedAt: now, updatedAt: now })
        .where(and(eq(rescheduleRequest.id, request.id), eq(rescheduleRequest.state, "pending")))
        .returning({ id: rescheduleRequest.id });
      if (declined.length === 0) throw new ConflictError("Request reschedule sudah tidak pending");

      await doReleaseRescheduleTarget(tx, request.id, now);
      return { status: "declined" as const };
    }

    if (request.priceDelta > 0n) {
      const moved = await tx
        .update(rescheduleRequest)
        .set({
          state: "awaitingPayment",
          decidedByUserId: input.vendorUserId,
          decidedAt: now,
          updatedAt: now,
        })
        .where(and(eq(rescheduleRequest.id, request.id), eq(rescheduleRequest.state, "pending")))
        .returning({ id: rescheduleRequest.id });
      if (moved.length === 0) throw new ConflictError("Request reschedule sudah tidak pending");

      /**
       * Gateway-only in Fase 9 (`balancePortion` 0). Funding a top-up from Platform Balance
       * would need a second balance-hold lifecycle keyed to the LINE, while
       * `releaseBalanceHold` is order-scoped and now checkout-scoped (D3) — a real feature,
       * not a one-line change, and deliberately out of this fase.
       */
      const [intent] = await tx
        .insert(paymentIntent)
        .values({
          orderId: line.orderId,
          purpose: "reschedule",
          orderLineId: line.id,
          state: "pending",
          amount: request.priceDelta,
          balancePortion: 0n,
          gatewayPortion: request.priceDelta,
          expiresAt: request.expiresAt,
        })
        .returning({ id: paymentIntent.id });

      await tx
        .update(rescheduleRequest)
        .set({ paymentIntentId: intent.id, updatedAt: now })
        .where(eq(rescheduleRequest.id, request.id));

      return {
        status: "awaiting_payment" as const,
        paymentIntentId: intent.id,
        amount: request.priceDelta,
      };
    }

    const applied = await doApplyRescheduleRequest(tx, {
      rescheduleRequestId: request.id,
      from: ["pending"],
      decidedByUserId: input.vendorUserId,
      now,
    });
    if (!applied.applied) throw new ConflictError("Request reschedule sudah tidak pending");

    return { status: "applied" as const, credited: applied.credited };
  });

  // The renter is waiting on exactly this answer (audit U1.12).
  if (orderLineId) {
    await notifyRescheduleDecided(db, {
      rescheduleRequestId: input.rescheduleRequestId,
      orderLineId,
      outcome: result.status,
    });
  }

  return result;
}

export type ApplyRescheduleResult =
  | { applied: false; reason: "not_in_expected_state" }
  | { applied: true; credited: Rupiah; charged: Rupiah };

/**
 * Commit a reschedule: inventory, the line's period, its pricing snapshot, and the money.
 *
 * The FIRST statement is a guarded UPDATE on `reschedule_request.state`, and everything
 * else hangs off its rowcount. That is what makes a duplicate webhook delivery or an
 * Inngest retry a no-op rather than a second application: the second caller finds the row
 * already `applied`, gets rowcount 0, and returns without moving inventory or money.
 * Assumes the caller owns the transaction.
 */
export async function doApplyRescheduleRequest(
  tx: Tx,
  input: {
    rescheduleRequestId: string;
    from: readonly ("pending" | "awaitingPayment")[];
    decidedByUserId?: string;
    now?: Date;
  },
): Promise<ApplyRescheduleResult> {
  const now = input.now ?? new Date();

  const claimed = await tx
    .update(rescheduleRequest)
    .set({
      state: "applied",
      appliedAt: now,
      updatedAt: now,
      ...(input.decidedByUserId
        ? { decidedByUserId: input.decidedByUserId, decidedAt: now }
        : {}),
    })
    .where(
      and(
        eq(rescheduleRequest.id, input.rescheduleRequestId),
        inArray(rescheduleRequest.state, [...input.from]),
      ),
    )
    .returning({ id: rescheduleRequest.id });

  if (claimed.length === 0) return { applied: false, reason: "not_in_expected_state" };

  const [request] = await tx
    .select()
    .from(rescheduleRequest)
    .where(eq(rescheduleRequest.id, input.rescheduleRequestId));
  const [line] = await tx.select().from(orderLine).where(eq(orderLine.id, request.orderLineId));
  if (!line) throw new NotFoundError("orderLine", request.orderLineId);

  const [orderRow] = await tx.select().from(order).where(eq(order.id, line.orderId));
  if (!orderRow) throw new NotFoundError("order", line.orderId);

  const newPeriod = fromRangeLiteral(request.requestedPeriod);

  await doApplyRescheduleReservations(tx, {
    rescheduleRequestId: request.id,
    orderLineId: line.id,
    kind: request.kind,
    newPeriod,
    now,
  });

  const deltaRent = request.newRentSubtotal - line.rentSubtotal;
  const deltaRenterFee = request.newRenterFee - line.renterFee;
  const deltaVendorFee = request.newVendorFee - line.vendorFee;

  let charged = 0n;
  let credited = 0n;

  if (request.priceDelta > 0n) {
    /**
     * D4 — the ceiling moves with the money. `captured_total` is what bounds every later
     * refund (E3); leaving it at the checkout figure would make a 100% cancellation unable
     * to return the top-up the renter demonstrably paid.
     */
    charged = request.priceDelta;

    await postLedgerTransaction(tx, {
      kind: "reschedule_topup",
      orderId: line.orderId,
      orderLineId: line.id,
      description: `Reschedule top-up (${request.kind})`,
      // D5 — one key per request, so a duplicate webhook cannot capture twice.
      idempotencyKey: `reschedule_topup:${request.id}`,
      entries: [
        { kind: "platform_cash", scopeId: null, amount: charged },
        { kind: "vendor_pending", scopeId: line.storeId, amount: -(deltaRent - deltaVendorFee) },
        { kind: "platform_revenue", scopeId: null, amount: -(deltaRenterFee + deltaVendorFee) },
      ],
    });
  } else if (request.priceDelta < 0n) {
    /**
     * D5 — an exact rupiah reversal, NOT `lineRefundEntries`. That function splits by an
     * INTEGER percent, and a credit of Rp 37.500 against Rp 200.000 of rent is 18,75% —
     * unrepresentable, so every shortening would quietly invent or swallow rupiah.
     *
     * C3 Fase 3 — clamped by what the line has actually been charged net of what it has
     * already given back, so a frozen absolute promo discount on a shrunken subtotal can
     * never pay out more than the renter ever handed over.
     */
    credited = clampRefund(-request.priceDelta, [line.refundedTotal], line.capturedTotal);

    if (credited > 0n) {
      await postLedgerTransaction(tx, {
        kind: "reschedule_credit",
        orderId: line.orderId,
        orderLineId: line.id,
        description: `Reschedule credit (${request.kind})`,
        idempotencyKey: `reschedule_credit:${request.id}`,
        entries: [
          { kind: "vendor_pending", scopeId: line.storeId, amount: -(deltaRent - deltaVendorFee) },
          { kind: "platform_revenue", scopeId: null, amount: -(deltaRenterFee + deltaVendorFee) },
          { kind: "renter_balance", scopeId: orderRow.renterId, amount: -credited },
        ],
      });

      await settleDebtFromBalance(tx, orderRow.renterId); // P2.1
    }
  }

  await tx
    .update(orderLine)
    .set({
      period: toRangeLiteral(newPeriod),
      unitPrice: request.newUnitPrice,
      billingUnits: request.newBillingUnits,
      rentSubtotal: request.newRentSubtotal,
      renterFee: request.newRenterFee,
      vendorFee: request.newVendorFee,
      capturedTotal: line.capturedTotal + charged,
      // I3/D4 — a credit is a refund that happened BEFORE any cancellation, and the next
      // refund has to know about it or it will hand back the full original total again.
      refundedTotal: line.refundedTotal + credited,
      // F1: `refund_anchor_at` is NOT touched. The refund tier keeps measuring notice
      // against what was originally booked, so moving the dates cannot upgrade a 0%
      // cancellation into a 100% one.
      updatedAt: now,
    })
    .where(eq(orderLine.id, line.id));

  await tx
    .update(order)
    .set({ capturedTotal: orderRow.capturedTotal + charged, updatedAt: now })
    .where(eq(order.id, line.orderId));

  return { applied: true, credited, charged };
}

/** Standalone entry point: opens its own SERIALIZABLE transaction and owns the retry. */
export async function applyRescheduleRequest(
  db: Database,
  input: { rescheduleRequestId: string; from: readonly ("pending" | "awaitingPayment")[]; now?: Date },
): Promise<ApplyRescheduleResult> {
  return withSerializableRetry(db, (tx) => doApplyRescheduleRequest(tx, input));
}

/**
 * G1 — the job that owns BOTH halves of an abandoned reschedule.
 *
 * `expire-availability-holds` deliberately skips these rows: it can free a reservation but
 * knows nothing about the request pointing at it, so on its own it would hand the target
 * period to someone else while the request still believed it held them.
 *
 * Note what this does NOT do: it never touches the order or the line. That is the whole
 * difference from `expirePaymentIntents` (D2), which cancels the entire order behind an
 * expired intent — correct for an unpaid checkout, catastrophic for an unpaid top-up.
 */
export async function expireRescheduleRequests(
  db: Database,
  options: { now?: Date } = {},
): Promise<number> {
  const now = options.now ?? new Date();

  const stale = await db
    .select({ id: rescheduleRequest.id, orderLineId: rescheduleRequest.orderLineId })
    .from(rescheduleRequest)
    .where(
      and(
        inArray(rescheduleRequest.state, ["pending", "awaitingPayment"]),
        lte(rescheduleRequest.expiresAt, now),
      ),
    );

  let expired = 0;
  for (const row of stale) {
    await withSerializableRetry(db, async (tx) => {
      // Guarded UPDATE + rowcount, with the deadline back inside the WHERE so a request
      // approved or applied since the SELECT simply stops matching (review A2 Fase 8).
      const claimed = await tx
        .update(rescheduleRequest)
        .set({ state: "expired", updatedAt: now })
        .where(
          and(
            eq(rescheduleRequest.id, row.id),
            inArray(rescheduleRequest.state, ["pending", "awaitingPayment"]),
            lte(rescheduleRequest.expiresAt, now),
          ),
        )
        .returning({ id: rescheduleRequest.id });
      if (claimed.length === 0) return;

      await doReleaseRescheduleTarget(tx, row.id, now);
      await tx
        .update(paymentIntent)
        .set({ state: "expired", updatedAt: now })
        .where(
          and(
            eq(paymentIntent.orderLineId, row.orderLineId),
            eq(paymentIntent.purpose, "reschedule"),
            inArray(paymentIntent.state, ["pending", "awaiting_gateway"]),
          ),
        );
      expired += 1;
    });
  }

  return expired;
}

/**
 * Read-only: the request a renter/vendor is currently looking at, if any.
 *
 * Deliberately not filtered to `pending`/`awaitingPayment`. This is the ONLY thing that
 * feeds `ReschedulePanel`/`RescheduleDecision` (both order-detail pages), and both already
 * render a terminal request's own state badge (`STATE_LABEL["applied" | "declined" |
 * "expired" | "cancelled"]`) — that code path existed but was unreachable, because scoping
 * this query to the live states meant the row disappeared the instant a decision landed. A
 * renter whose top-up just captured, or whose request was just declined, reloaded the page
 * to find no trace of it: `ReschedulePanel`'s `!live && (canReschedule || canExtend)` branch
 * rendered as if nothing had ever been requested. The most recent request (any state) is
 * what answers "what happened to the change I asked for" until a new one replaces it.
 */
export async function getActiveRescheduleRequest(
  executor: Executor,
  orderLineId: string,
): Promise<typeof rescheduleRequest.$inferSelect | null> {
  const [row] = await executor
    .select()
    .from(rescheduleRequest)
    .where(eq(rescheduleRequest.orderLineId, orderLineId))
    .orderBy(desc(rescheduleRequest.createdAt))
    .limit(1);
  return row ?? null;
}
