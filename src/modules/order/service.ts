import { and, desc, eq, inArray, sql } from "drizzle-orm";
import type { Database, Executor, Tx } from "@/db/executor";
import { cart } from "@/db/schema/cart";
import { order, orderLine, orderLineStatusHistory, rescheduleRequest } from "@/db/schema/order";
import { paymentIntent, debtClaim } from "@/db/schema/payment";
import { promoCodeUsage } from "@/db/schema/promo";
import { reservation } from "@/db/schema/availability";
import { store, cancellationPolicy, cancellationPolicyTier } from "@/db/schema/catalog";
import { ConflictError, NotFoundError, UnauthorizedError, ValidationError } from "@/lib/errors";
import { addHours, diffHours } from "@/lib/time";
import { allocateLargestRemainder, type Rupiah } from "@/lib/money";
import { toRangeLiteral } from "@/modules/availability/period";
import { doHoldSlots, HOLD_TTL_HOURS, withSerializableRetry } from "@/modules/availability/service";
import type { SlotRequest } from "@/modules/availability/policy";
import { listCartLines } from "@/modules/cart/service";
import { freezePricingSnapshot, FEE_RATES } from "@/modules/pricing/policy";
import { doReservePromoUsage, doVoidPromoUsage, doConsumePromoUsage } from "@/modules/promo/service";
import { capturedForOrder, postLedgerTransaction, renterSpendableBalance } from "@/modules/ledger/service";
import { settleDebtFromBalance } from "@/modules/payment/debt";
import {
  assertRefundWithinCaptured,
  clampRefund,
  computeRefund,
  DEFAULT_POLICIES,
  type CancelActor,
  type CancellationPolicyData,
  type RefundBreakdown,
} from "@/modules/refund/policy";
import {
  assertFundingSane,
  assertTransition,
  canTransition,
  captureEntriesForLeg,
  hasVendorConfirmed,
  isTerminal,
  lineObligations,
  lineRefundEntries,
  mergeEntries,
  planFunding,
  type CancelReason,
  type LineObligations,
  type OrderLineStatus,
} from "./policy";

export type CheckoutResult = {
  orderId: string;
  paymentIntentId: string;
  capturedTotal: Rupiah;
  debtAmount: Rupiah;
  amountDue: Rupiah;
  balancePortion: Rupiah;
  gatewayPortion: Rupiah;
  expiresAt: Date;
};

/**
 * Turn a cart into an order. ONE outermost SERIALIZABLE transaction covering reservations,
 * promo quota, the order rows, the balance hold and the payment intent (review A1).
 *
 * ## Lock acquisition order (review A3)
 *
 * 1. `promo_code` row lock (`SELECT … FOR UPDATE`)
 * 2. reservation inserts, sorted by `item_id` (review A9)
 * 3. everything else — cart guard, debt claim, order rows
 *
 * Fase 5 introduces a second lock class alongside the reservation GiST locks, and two
 * checkouts acquiring them in opposite orders deadlock. A fixed global order prevents that
 * by construction instead of leaving the retry loop to mop it up.
 *
 * ## What is NOT here (review B2/A5)
 *
 * No gateway call. This closure is re-executed on `40001`, and a retry would mint a second
 * Snap token the renter could also pay. The gateway is called after this commits, keyed by
 * `payment_intent.id`.
 */
export async function checkout(
  db: Database,
  input: { cartId: string; renterId: string; now?: Date },
  options: { random?: () => number; sleep?: (ms: number) => Promise<void> } = {},
): Promise<CheckoutResult> {
  const now = input.now ?? new Date();
  /**
   * One deadline, computed once, used by BOTH the payment intent and every reservation
   * hold (review D2). Deriving them separately guarantees they drift apart.
   */
  const expiresAt = addHours(now, HOLD_TTL_HOURS);

  return withSerializableRetry(
    db,
    async (tx) => {
      // Same lock, same key derivation as `cart.service.addCartLine`'s own first statement —
      // see that comment for why. Re-acquired on every SERIALIZABLE retry, which is correct:
      // each retry is a brand new transaction, and must re-win the race exactly the same way.
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext('cart'), hashtext(${input.renterId}))`);
      const [cartRow] = await tx.select().from(cart).where(eq(cart.id, input.cartId));
      if (!cartRow) throw new NotFoundError("cart", input.cartId);
      if (cartRow.renterId !== input.renterId) {
        throw new ConflictError("Cart bukan milik renter ini");
      }

      const lines = await listCartLines(tx, input.cartId);
      if (lines.length === 0) throw new ConflictError("Cart kosong");

      // --- 1. PROMO FIRST (review A3) -------------------------------------
      let promoUsageId: string | null = null;
      let promoDiscount = 0n;
      let promoBornByPlatform = 0n;

      if (cartRow.promoCodeId) {
        const reserved = await doReservePromoUsage(tx, {
          promoCodeId: cartRow.promoCodeId,
          userId: input.renterId,
          lines: lines.map((line) => ({
            storeId: line.storeId,
            categoryId: line.categoryId,
            rentSubtotal: line.rentSubtotal,
            deliveryFee: line.deliveryFeeShare,
          })),
          now,
        });
        promoUsageId = reserved.usageId;
        promoDiscount = reserved.application.discount;
        promoBornByPlatform = reserved.application.platformBorne;
      }

      // --- 2. RESERVATIONS, item_id asc (review A9) ------------------------
      const requests: SlotRequest[] = lines.map((line) => ({
        itemId: line.itemId,
        qty: line.qty,
        period: line.period,
        cartLineId: line.id,
      }));
      const held = await doHoldSlots(tx, { requests, expiresAt, now });

      // --- 3. Cart guard (review A4) ---------------------------------------
      const converted = await tx
        .update(cart)
        .set({ status: "converted", updatedAt: now })
        .where(and(eq(cart.id, input.cartId), eq(cart.status, "active")))
        .returning({ id: cart.id });
      if (converted.length === 0) {
        throw new ConflictError("Cart ini sudah pernah di-checkout");
      }

      // --- 4. Order + frozen line snapshots (review C1) --------------------
      // Spread the cart-level discount across lines by rental value so each line carries
      // its own frozen share; the obligations maths below is per line.
      const weights = lines.map((line) => line.rentSubtotal);
      const discountShares = allocateLargestRemainder(promoDiscount, weights);
      const platformShares = allocateLargestRemainder(promoBornByPlatform, weights);

      const snapshots = lines.map((line, index) =>
        freezePricingSnapshot({
          tiers: line.tiers,
          period: line.period,
          qty: line.qty,
          deposit: line.deposit,
          operatorIncluded: line.operatorIncluded,
          deliveryFee: line.deliveryFeeShare,
          promoCodeId: cartRow.promoCodeId,
          promoDiscount: discountShares[index],
          promoDiscountBornByPlatform: platformShares[index],
        }),
      );

      const capturedTotal = snapshots.reduce((sum, snapshot) => sum + snapshot.capturedTotal, 0n);
      if (snapshots.some((snapshot) => snapshot.taxAmount !== 0n)) {
        // Plan §8 point 8 keeps tax out of MVP scope; the ledger has no account for it, so
        // a non-zero value would be silently misfiled as revenue. Fail instead.
        throw new ValidationError("taxAmount belum didukung ledger (plan §8 poin 8)");
      }

      const [orderRow] = await tx
        .insert(order)
        .values({
          renterId: input.renterId,
          cartId: input.cartId,
          promoCodeId: cartRow.promoCodeId,
          promoUsageId,
          promoDiscount,
          promoDiscountBornByPlatform: promoBornByPlatform,
          capturedTotal,
        })
        .returning({ id: order.id });

      const createdLines: { id: string; storeId: string }[] = [];
      for (const [index, line] of lines.entries()) {
        const snapshot = snapshots[index];
        const [row] = await tx
          .insert(orderLine)
          .values({
            orderId: orderRow.id,
            itemId: line.itemId,
            storeId: line.storeId,
            cancellationPolicyId: line.cancellationPolicyId,
            bookingType: line.bookingType,
            deliveryGroupRef: line.deliveryGroupId,
            qty: line.qty,
            period: toRangeLiteral(line.period),
            // I5/F1 — the notice clock starts against what was booked HERE and never moves
            // again, so a later reschedule cannot upgrade the refund tier.
            refundAnchorAt: line.period.start,
            status: "awaitingPayment",
            unitPrice: snapshot.unitPrice,
            renterFeeRate: FEE_RATES.renter,
            billingUnitHours: snapshot.billingUnitHours,
            billingUnits: snapshot.billingUnits,
            rentSubtotal: snapshot.rentSubtotal,
            renterFee: snapshot.renterFee,
            depositTotal: snapshot.depositTotal,
            deliveryFee: snapshot.deliveryFee,
            taxAmount: snapshot.taxAmount,
            vendorFeeRate: snapshot.vendorFeeRate,
            vendorFee: snapshot.vendorFee,
            promoDiscount: snapshot.promoDiscount,
            promoDiscountBornByPlatform: snapshot.promoDiscountBornByPlatform,
            capturedTotal: snapshot.capturedTotal,
          })
          .returning({ id: orderLine.id });

        createdLines.push({ id: row.id, storeId: line.storeId });

        await tx.insert(orderLineStatusHistory).values({
          orderLineId: row.id,
          fromStatus: null,
          toStatus: "awaitingPayment",
          reason: "checkout",
        });
      }

      // Bind the reservations to their order lines now that the lines exist.
      const lineIdByCartLine = new Map(lines.map((line, index) => [line.id, createdLines[index].id]));
      for (const reservationRow of held) {
        const orderLineId = reservationRow.cartLineId
          ? lineIdByCartLine.get(reservationRow.cartLineId)
          : undefined;
        if (!orderLineId) continue;
        await tx
          .update(reservation)
          .set({ orderLineId, updatedAt: now })
          .where(eq(reservation.id, reservationRow.id));
      }

      if (promoUsageId) {
        await tx
          .update(promoCodeUsage)
          .set({ orderId: orderRow.id, updatedAt: now })
          .where(eq(promoCodeUsage.id, promoUsageId));
      }

      // --- 5. Debt claim (review E1) ---------------------------------------
      // Conditional UPDATE + rowcount: a second tab gets 0 rows and simply does not
      // attach the debt, so it can never be collected twice.
      const attachedDebt = await tx
        .update(debtClaim)
        .set({ state: "attached", attachedOrderId: orderRow.id })
        .where(and(eq(debtClaim.userId, input.renterId), eq(debtClaim.state, "outstanding")))
        .returning({ id: debtClaim.id, amount: debtClaim.amount });
      const debtAmount = attachedDebt[0]?.amount ?? 0n;

      // --- 6. Funding split (review C1) ------------------------------------
      const amountDue = capturedTotal + debtAmount;
      const spendable = await renterSpendableBalance(tx, input.renterId);
      const funding = planFunding(amountDue, spendable);
      // P2.1 — refuse to mint an intent whose legs the capture path cannot split.
      assertFundingSane({
        balancePortion: funding.balancePortion,
        orderFunding: capturedTotal,
        debtAmount,
      });

      if (funding.balancePortion > 0n) {
        // HOLD, do not spend. A gateway timeout is an unknown outcome, not a failure, so
        // the money waits in `renter_balance_reserved` until the outcome is certain.
        await postLedgerTransaction(tx, {
          kind: "balance_hold",
          orderId: orderRow.id,
          description: "Balance earmarked for checkout",
          entries: [
            { kind: "renter_balance", scopeId: input.renterId, amount: funding.balancePortion },
            {
              kind: "renter_balance_reserved",
              scopeId: input.renterId,
              amount: -funding.balancePortion,
            },
          ],
        });
      }

      // --- 7. Payment intent (review H1/A5) --------------------------------
      const [intent] = await tx
        .insert(paymentIntent)
        .values({
          orderId: orderRow.id,
          state: "pending",
          amount: amountDue,
          balancePortion: funding.balancePortion,
          gatewayPortion: funding.gatewayPortion,
          expiresAt,
        })
        .returning({ id: paymentIntent.id });

      return {
        orderId: orderRow.id,
        paymentIntentId: intent.id,
        capturedTotal,
        debtAmount,
        amountDue,
        balancePortion: funding.balancePortion,
        gatewayPortion: funding.gatewayPortion,
        expiresAt,
      };
    },
    options,
  );
}

/**
 * Transition one order line via a guarded UPDATE + rowcount — never read-then-write.
 *
 * The caller declares every legal origin status up front (`from`) and `assertTransition`
 * validates each one statically, with no DB read involved. The mutation itself is a
 * single `UPDATE … WHERE id = ? AND status IN (from)`: the origin is re-checked by
 * Postgres atomically with the write, so there is no gap between "check" and "write" for
 * a concurrent actor to land in. This has to hold even though only a vendor drives these
 * transitions today, because Fase 8's auto-cancel job will race the exact same rows later
 * and must not need this rebuilt to be safe (review D1).
 *
 * `fromStatus` on the history row is read from the line's own append-only history rather
 * than from a pre-update SELECT — informational only, never a gate — because it is exact
 * even when `from` lists several candidate origins (e.g. `renterCancel`).
 */
export async function doTransitionOrderLine(
  tx: Tx,
  input: {
    orderLineId: string;
    from: OrderLineStatus | readonly OrderLineStatus[];
    to: OrderLineStatus;
    reason?: string;
  },
): Promise<boolean> {
  const fromList = Array.isArray(input.from) ? input.from : [input.from];
  for (const from of fromList) assertTransition(from, input.to);

  const updated = await tx
    .update(orderLine)
    .set({
      status: input.to,
      cancelReason: isTerminal(input.to) ? (input.reason ?? null) : null,
      updatedAt: new Date(),
    })
    .where(and(eq(orderLine.id, input.orderLineId), inArray(orderLine.status, fromList)))
    .returning({ id: orderLine.id });

  if (updated.length === 0) return false;

  const [previous] = await tx
    .select({ toStatus: orderLineStatusHistory.toStatus })
    .from(orderLineStatusHistory)
    .where(eq(orderLineStatusHistory.orderLineId, input.orderLineId))
    .orderBy(desc(orderLineStatusHistory.createdAt))
    .limit(1);

  await tx.insert(orderLineStatusHistory).values({
    orderLineId: input.orderLineId,
    fromStatus: previous?.toStatus ?? null,
    toStatus: input.to,
    reason: input.reason,
  });

  return true;
}

/**
 * Release everything a dead checkout was holding — reservations, promo quota, the debt
 * claim, and any balance hold (review E2).
 *
 * One routine driven by the order reaching a terminal status, not compensation scattered
 * across `catch` blocks: a process that dies between two separate transactions leaves the
 * quota consumed and the debt stranded, and the partial unique index then blocks the user
 * from ever being billed for that debt again. Idempotent, so retrying is always safe.
 */
export async function doCompensateOrder(
  tx: Tx,
  orderId: string,
  now: Date = new Date(),
): Promise<void> {
  const [orderRow] = await tx.select().from(order).where(eq(order.id, orderId));
  if (!orderRow) throw new NotFoundError("order", orderId);

  const lines = await tx
    .select({ id: orderLine.id })
    .from(orderLine)
    .where(eq(orderLine.orderId, orderId));
  const lineIds = lines.map((line) => line.id);

  if (lineIds.length > 0) {
    await tx
      .update(reservation)
      .set({ state: "released", updatedAt: now })
      .where(
        and(
          inArray(reservation.orderLineId, lineIds),
          inArray(reservation.state, ["hold", "confirmed"]),
        ),
      );
  }

  if (orderRow.promoUsageId) {
    const [usage] = await tx
      .select({ state: promoCodeUsage.state })
      .from(promoCodeUsage)
      .where(eq(promoCodeUsage.id, orderRow.promoUsageId));
    if (usage?.state === "reserved") {
      await doVoidPromoUsage(tx, orderRow.promoUsageId);
    }
  }

  // Back to `outstanding` so the next checkout picks it up. Leaving it `attached` would
  // both lose the debt and, thanks to the partial unique index, block any replacement.
  await tx
    .update(debtClaim)
    .set({ state: "outstanding", attachedOrderId: null })
    .where(and(eq(debtClaim.attachedOrderId, orderId), eq(debtClaim.state, "attached")));

  await releaseBalanceHold(tx, orderId, orderRow.renterId, now);
}

/**
 * Give back any balance still earmarked for this order. No-op when nothing is held.
 *
 * `purpose = 'checkout'` (D3): a reschedule intent part-funded from Platform Balance holds
 * its own `balancePortion`, and summing both here would release money that is still
 * committed to a live reschedule.
 */
export async function releaseBalanceHold(
  tx: Tx,
  orderId: string,
  renterId: string,
  now: Date = new Date(),
): Promise<void> {
  void now;
  const [row] = await tx
    .select({ total: sql<string>`COALESCE(SUM(${paymentIntent.balancePortion}), 0)::text` })
    .from(paymentIntent)
    .where(
      and(
        eq(paymentIntent.orderId, orderId),
        eq(paymentIntent.purpose, "checkout"),
        inArray(paymentIntent.state, ["pending", "awaiting_gateway"]),
      ),
    );

  const held = BigInt(row?.total ?? "0");
  if (held === 0n) return;

  await postLedgerTransaction(tx, {
    kind: "balance_release",
    orderId,
    description: "Balance hold released",
    entries: [
      { kind: "renter_balance_reserved", scopeId: renterId, amount: held },
      { kind: "renter_balance", scopeId: renterId, amount: -held },
    ],
  });

  await settleDebtFromBalance(tx, renterId); // P2.1
}

/** Cancel every non-terminal line and run compensation. Used by expiry and by D1/D3. */
export async function doCancelOrder(
  tx: Tx,
  input: { orderId: string; reason: CancelReason; now?: Date },
): Promise<void> {
  const now = input.now ?? new Date();

  const lines = await tx
    .select({ id: orderLine.id, status: orderLine.status })
    .from(orderLine)
    .where(eq(orderLine.orderId, input.orderId));

  for (const line of lines) {
    if (isTerminal(line.status)) continue;
    await doTransitionOrderLine(tx, {
      orderLineId: line.id,
      from: line.status,
      to: "cancelled",
      reason: input.reason,
    });
  }

  await doCompensateOrder(tx, input.orderId, now);

  // `purpose = 'checkout'` (D3) — a reschedule intent belongs to one line's own lifecycle,
  // and `doCompensateOrderLine` retires it there. Cancelling it from here would kill an
  // in-flight reschedule on a line this cancellation may not even involve.
  await tx
    .update(paymentIntent)
    .set({ state: "cancelled", updatedAt: now })
    .where(
      and(
        eq(paymentIntent.orderId, input.orderId),
        eq(paymentIntent.purpose, "checkout"),
        inArray(paymentIntent.state, ["pending", "awaiting_gateway"]),
      ),
    );
}

export async function cancelOrder(
  db: Database,
  input: { orderId: string; reason: CancelReason; now?: Date },
): Promise<void> {
  await withSerializableRetry(db, (tx) => doCancelOrder(tx, input));
}

/** Has any money actually been captured for this order yet? */
export async function orderHasCapture(executor: Executor, orderId: string): Promise<boolean> {
  return (await capturedForOrder(executor, orderId)) > 0n;
}

/**
 * Compensation for ONE cancelled line, not the whole order (review A3).
 *
 * `doCompensateOrder` releases order-scoped resources unconditionally, which is right when
 * the entire order dies but wrong when a single line is cancelled out of several. So:
 * this line's reservation is always released, while the promo redemption, the debt claim
 * and any balance hold — all order-scoped — are only released once EVERY line of the order
 * has reached a terminal status.
 */
export async function doCompensateOrderLine(
  tx: Tx,
  orderLineId: string,
  now: Date = new Date(),
): Promise<void> {
  const [line] = await tx
    .select({ orderId: orderLine.orderId })
    .from(orderLine)
    .where(eq(orderLine.id, orderLineId));
  if (!line) throw new NotFoundError("orderLine", orderLineId);

  await tx
    .update(reservation)
    .set({ state: "released", updatedAt: now })
    .where(
      and(eq(reservation.orderLineId, orderLineId), inArray(reservation.state, ["hold", "confirmed"])),
    );

  await cancelInFlightReschedule(tx, orderLineId, now); // G2

  const siblings = await tx
    .select({ status: orderLine.status })
    .from(orderLine)
    .where(eq(orderLine.orderId, line.orderId));
  if (!siblings.every((sibling) => isTerminal(sibling.status))) return;

  await doCompensateOrder(tx, line.orderId, now);

  await tx
    .update(paymentIntent)
    .set({ state: "cancelled", updatedAt: now })
    .where(
      and(
        eq(paymentIntent.orderId, line.orderId),
        eq(paymentIntent.purpose, "checkout"),
        inArray(paymentIntent.state, ["pending", "awaiting_gateway"]),
      ),
    );
}

export type AutoCancelLineResult =
  | { status: "skipped" }
  | { status: "cancelled"; refunded: Rupiah };

/**
 * Cancel ONE order line whose §9 deadline has passed.
 *
 * Deliberately not `doCancelOrder` (review A2): that routine cancels whatever non-terminal
 * status it finds, so a line the vendor confirmed a moment ago is cancelled under a
 * deadline rule that no longer applies to it. Here the expected origin status AND the
 * time predicate live in the same `WHERE`, so Postgres re-checks both atomically with the
 * write and a line that moved on simply reports `skipped`.
 *
 * The anchor comparison is what makes a Fase 9 reschedule safe (review A5): shifting
 * `period` changes `lower(period)`, the row stops matching the cutoff, nothing happens.
 *
 * If the order was already paid, the refund runs BEFORE compensation (review A1) — §7.1
 * puts a system cancellation at 100%, and the previous behaviour released the inventory
 * while silently keeping the renter's money.
 */
export async function doAutoCancelOrderLine(
  tx: Tx,
  input: {
    orderLineId: string;
    expectedStatus: OrderLineStatus;
    /** Column the deadline is measured from; must be <= `anchorCutoff` for the cancel to fire. */
    anchor: "orderCreatedAt" | "periodStart";
    anchorCutoff: Date;
    reason: string;
    now?: Date;
  },
): Promise<AutoCancelLineResult> {
  const now = input.now ?? new Date();

  const anchorPredicate =
    input.anchor === "periodStart"
      ? sql`lower(${orderLine.period}) <= ${input.anchorCutoff.toISOString()}`
      : sql`${order.createdAt} <= ${input.anchorCutoff.toISOString()}`;

  const eligible = await tx
    .select({ id: orderLine.id })
    .from(orderLine)
    .innerJoin(order, eq(orderLine.orderId, order.id))
    .where(
      and(
        eq(orderLine.id, input.orderLineId),
        eq(orderLine.status, input.expectedStatus),
        anchorPredicate,
      ),
    );
  if (eligible.length === 0) return { status: "skipped" };

  // Same predicate, now as the write guard — the SELECT above only narrowed the candidate.
  const moved = await tx
    .update(orderLine)
    .set({ status: "cancelled", cancelReason: input.reason, updatedAt: now })
    .where(
      and(
        eq(orderLine.id, input.orderLineId),
        eq(orderLine.status, input.expectedStatus),
        input.anchor === "periodStart"
          ? sql`lower(${orderLine.period}) <= ${input.anchorCutoff.toISOString()}`
          : sql`true`,
      ),
    )
    .returning({ id: orderLine.id, orderId: orderLine.orderId });
  if (moved.length === 0) return { status: "skipped" };

  const [previous] = await tx
    .select({ toStatus: orderLineStatusHistory.toStatus })
    .from(orderLineStatusHistory)
    .where(eq(orderLineStatusHistory.orderLineId, input.orderLineId))
    .orderBy(desc(orderLineStatusHistory.createdAt))
    .limit(1);

  await tx.insert(orderLineStatusHistory).values({
    orderLineId: input.orderLineId,
    fromStatus: previous?.toStatus ?? null,
    toStatus: "cancelled",
    reason: input.reason,
  });

  let refunded = 0n;
  if (await orderHasCapture(tx, moved[0].orderId)) {
    const [line] = await tx.select().from(orderLine).where(eq(orderLine.id, input.orderLineId));
    refunded = await refundOrderLine(tx, {
      line,
      cancelledBy: "system",
      vendorConfirmed: true,
      now,
    });
  }

  await doCompensateOrderLine(tx, input.orderLineId, now);

  return { status: "cancelled", refunded };
}

/** Obligations for every line of an order — the input to `captureEntriesForLeg`. */
export async function loadOrderObligations(
  executor: Executor,
  orderId: string,
): Promise<LineObligations[]> {
  const lines = await executor.select().from(orderLine).where(eq(orderLine.orderId, orderId));

  return lines.map((line) =>
    lineObligations({
      orderLineId: line.id,
      storeId: line.storeId,
      rentSubtotal: line.rentSubtotal,
      renterFee: line.renterFee,
      vendorFee: line.vendorFee,
      depositTotal: line.depositTotal,
      deliveryFee: line.deliveryFee,
      promoDiscount: line.promoDiscount,
      promoDiscountBornByPlatform: line.promoDiscountBornByPlatform,
    }),
  );
}

// =============================================================================
// Fase 6 — vendor ops (plan §9, §7.1, §11)
// =============================================================================

type OrderLineRow = typeof orderLine.$inferSelect;

/**
 * Every vendor op checks this in the service layer — never assumed from middleware. A
 * vendor may only act on an order line that belongs to a store they own.
 */
async function assertVendorOwnsOrderLine(
  executor: Executor,
  orderLineId: string,
  vendorUserId: string,
): Promise<OrderLineRow> {
  const [line] = await executor.select().from(orderLine).where(eq(orderLine.id, orderLineId));
  if (!line) throw new NotFoundError("orderLine", orderLineId);

  const [storeRow] = await executor
    .select({ ownerId: store.ownerId })
    .from(store)
    .where(eq(store.id, line.storeId));
  if (!storeRow) throw new NotFoundError("store", line.storeId);

  if (storeRow.ownerId !== vendorUserId) {
    throw new UnauthorizedError("Vendor bukan pemilik toko untuk order line ini");
  }

  return line;
}

/**
 * Read the policy frozen at checkout (`order_line.cancellation_policy_id`, review H7's
 * sibling gap — see the schema comment). Tiers are read LIVE from
 * `cancellation_policy_tier`: plan §7.1 stores them as data specifically so admins can
 * edit percentages without a deploy, so only WHICH policy applies is frozen, not the
 * numbers underneath it.
 */
async function loadCancellationPolicyForLine(
  executor: Executor,
  cancellationPolicyId: string,
): Promise<CancellationPolicyData> {
  const [policyRow] = await executor
    .select()
    .from(cancellationPolicy)
    .where(eq(cancellationPolicy.id, cancellationPolicyId));
  if (!policyRow) throw new NotFoundError("cancellationPolicy", cancellationPolicyId);

  const tierRows = await executor
    .select()
    .from(cancellationPolicyTier)
    .where(eq(cancellationPolicyTier.policyId, cancellationPolicyId));

  return {
    type: policyRow.type,
    fullRefundBeforeVendorConfirm: DEFAULT_POLICIES[policyRow.type].fullRefundBeforeVendorConfirm,
    tiers: tierRows.map((tier) => ({
      minHoursBeforeStart: tier.minHoursBeforeStart,
      refundPercent: tier.refundPercent,
    })),
  };
}

/**
 * G2 — close out a reschedule that was still in flight when its line died.
 *
 * The target hold itself needs nothing here: it carries the line's `order_line_id`, so
 * every "release this line's reservations" sweep already covers it. What is left is the
 * paperwork, and it lives in the two chokepoints every terminal path runs through rather
 * than in `declineOrder`, `renterCancel` and the auto-cancel job separately.
 */
async function cancelInFlightReschedule(tx: Tx, orderLineId: string, now: Date): Promise<void> {
  await tx
    .update(rescheduleRequest)
    .set({ state: "cancelled", updatedAt: now })
    .where(
      and(
        eq(rescheduleRequest.orderLineId, orderLineId),
        inArray(rescheduleRequest.state, ["pending", "awaitingPayment"]),
      ),
    );

  await tx
    .update(paymentIntent)
    .set({ state: "cancelled", updatedAt: now })
    .where(
      and(
        eq(paymentIntent.orderLineId, orderLineId),
        eq(paymentIntent.purpose, "reschedule"),
        inArray(paymentIntent.state, ["pending", "awaiting_gateway"]),
      ),
    );
}

/** Release whatever this line's reservation is holding — the rental will not happen. */
async function releaseLineReservation(tx: Tx, orderLineId: string, now: Date): Promise<void> {
  await tx
    .update(reservation)
    .set({ state: "released", updatedAt: now })
    .where(
      and(eq(reservation.orderLineId, orderLineId), inArray(reservation.state, ["hold", "confirmed"])),
    );

  await cancelInFlightReschedule(tx, orderLineId, now);
}

/**
 * Refund one already-captured line per its frozen policy tier (plan §7.1) and release its
 * reservation. Shared by `declineOrder` and `renterCancel` — the only difference between
 * them is `cancelledBy`, which `computeRefund` already turns into the right percentage
 * (vendor/system always 100%; renter follows the tier and forfeits the service fee once
 * the vendor has confirmed).
 */
async function refundOrderLine(
  tx: Tx,
  input: { line: OrderLineRow; cancelledBy: CancelActor; vendorConfirmed: boolean; now: Date },
): Promise<Rupiah> {
  const { line, now } = input;

  const [orderRow] = await tx
    .select({ renterId: order.renterId })
    .from(order)
    .where(eq(order.id, line.orderId));
  if (!orderRow) throw new NotFoundError("order", line.orderId);

  const policy = await loadCancellationPolicyForLine(tx, line.cancellationPolicyId);
  /**
   * F1 — measured from `refundAnchorAt`, NOT `lower(period)`.
   *
   * The tier answers "how much notice did you give against what you booked". Reading the
   * live period instead let a renter owed 0% for cancelling tomorrow's booking reschedule
   * three months out and cancel for 100% — a free-cancellation path that a vendor opens
   * themselves by approving what looks like a harmless date change.
   */
  const hoursBeforeStart = diffHours(line.refundAnchorAt, now);

  const breakdown = computeRefund({
    policy,
    captured: {
      rentSubtotal: line.rentSubtotal,
      renterFee: line.renterFee,
      deliveryFee: line.deliveryFee,
      deposit: line.depositTotal,
    },
    cancelledBy: input.cancelledBy,
    vendorConfirmed: input.vendorConfirmed,
    hoursBeforeStart,
  });

  const entries = lineRefundEntries({
    storeId: line.storeId,
    orderLineId: line.id,
    renterId: orderRow.renterId,
    rentSubtotal: line.rentSubtotal,
    renterFee: line.renterFee,
    vendorFee: line.vendorFee,
    promoDiscountBornByPlatform: line.promoDiscountBornByPlatform,
    promoDiscountBornByVendor: line.promoDiscount - line.promoDiscountBornByPlatform,
    capturedTotal: line.capturedTotal,
    refund: breakdown,
  });

  const rawRefund = -(entries.find((entry) => entry.kind === "renter_balance")?.amount ?? 0n);

  /**
   * D4/I3 — `priorRefunds` is the line's real history now, not `[]`.
   *
   * Hard-coding an empty list was true while cancellation was terminal and could only
   * happen once. A reschedule shortening credit is a refund that lands BEFORE any
   * cancellation, so a later 100% tier would hand back the full original total again on top
   * of it. Clamping (rather than throwing) keeps a legitimate cancellation from failing
   * outright just because a credit already consumed part of the ceiling.
   */
  const refundAmount = clampRefund(rawRefund, [line.refundedTotal], line.capturedTotal);
  assertRefundWithinCaptured(line.id, [line.refundedTotal], refundAmount, line.capturedTotal);

  if (refundAmount > 0n) {
    if (refundAmount !== rawRefund) {
      // The entries were built for the unclamped figure; move the difference back to the
      // same sink `lineRefundEntries` uses for its own rounding residue.
      const shortfall = rawRefund - refundAmount;
      const renterEntry = entries.find((entry) => entry.kind === "renter_balance")!;
      renterEntry.amount += shortfall;
      const sink = entries.find((entry) => entry.kind === "platform_revenue");
      if (sink) sink.amount -= shortfall;
      else entries.push({ kind: "platform_revenue", scopeId: null, amount: -shortfall });
    }

    await postLedgerTransaction(tx, {
      kind: "refund",
      orderId: line.orderId,
      orderLineId: line.id,
      description: `Refund (${input.cancelledBy}): ${breakdown.refundPercent}%`,
      entries,
    });

    await tx
      .update(orderLine)
      .set({ refundedTotal: line.refundedTotal + refundAmount, updatedAt: now })
      .where(eq(orderLine.id, line.id));

    // P2.1 — a refund can lift the renter out of debt; the claim must follow the balance.
    await settleDebtFromBalance(tx, orderRow.renterId);
  }

  await releaseLineReservation(tx, line.id, now);

  return refundAmount;
}

/**
 * Order reached a terminal status everywhere — close out its promo redemption exactly
 * once (review C2's usage lifecycle: `consumed` only once the redemption is truly final).
 * A no-op for orders without a promo, or while any sibling line is still in flight.
 */
export async function maybeConsumeOrderPromo(tx: Tx, orderLineId: string): Promise<void> {
  const [line] = await tx
    .select({ orderId: orderLine.orderId })
    .from(orderLine)
    .where(eq(orderLine.id, orderLineId));
  if (!line) return;

  const [orderRow] = await tx
    .select({ promoUsageId: order.promoUsageId })
    .from(order)
    .where(eq(order.id, line.orderId));
  if (!orderRow?.promoUsageId) return;

  const siblings = await tx
    .select({ status: orderLine.status })
    .from(orderLine)
    .where(eq(orderLine.orderId, line.orderId));
  if (!siblings.every((sibling) => isTerminal(sibling.status))) return;

  const [usage] = await tx
    .select({ state: promoCodeUsage.state })
    .from(promoCodeUsage)
    .where(eq(promoCodeUsage.id, orderRow.promoUsageId));
  if (usage?.state === "reserved") {
    await doConsumePromoUsage(tx, orderRow.promoUsageId);
  }
}

/**
 * Vendor confirms the booking (plan §9: `awaitingConfirmation -> waitingForDelivery |
 * waitingForPickup`). Pure business-status transition — the reservation is already
 * `confirmed` from Fase 5's payment webhook (review A7), which runs at payment success
 * specifically so the hold survives however long the vendor takes to confirm, rather than
 * expiring against the 2-hour PAYMENT window. See `docs/decisions/0002` for why this does
 * not call `confirmHold` again.
 */
export async function confirmOrder(
  db: Database,
  input: { orderLineId: string; vendorUserId: string },
): Promise<void> {
  await db.transaction(async (tx) => {
    const line = await assertVendorOwnsOrderLine(tx, input.orderLineId, input.vendorUserId);
    const to: OrderLineStatus = line.deliveryGroupRef ? "waitingForDelivery" : "waitingForPickup";

    const ok = await doTransitionOrderLine(tx, {
      orderLineId: input.orderLineId,
      from: "awaitingConfirmation",
      to,
      reason: "vendor_confirmed",
    });
    if (!ok) throw new ConflictError("Order line tidak dalam status awaitingConfirmation");
  });
}

/** Vendor declines the booking. §7.1: 100% refund including every fee, no exceptions. */
export async function declineOrder(
  db: Database,
  input: { orderLineId: string; vendorUserId: string; now?: Date },
): Promise<Rupiah> {
  const now = input.now ?? new Date();

  return db.transaction(async (tx) => {
    const line = await assertVendorOwnsOrderLine(tx, input.orderLineId, input.vendorUserId);

    const ok = await doTransitionOrderLine(tx, {
      orderLineId: input.orderLineId,
      from: "awaitingConfirmation",
      to: "declined",
      reason: "vendor_declined",
    });
    if (!ok) throw new ConflictError("Order line tidak dalam status awaitingConfirmation");

    return refundOrderLine(tx, { line, cancelledBy: "vendor", vendorConfirmed: true, now });
  });
}

/**
 * Vendor hands the item directly to the renter (self-pickup: `waitingForPickup ->
 * renting`). No intermediate "in transit" status exists for this path in plan §9 — the
 * hand-off itself starts the rental.
 */
export async function leaveStore(
  db: Database,
  input: { orderLineId: string; vendorUserId: string },
): Promise<void> {
  await db.transaction(async (tx) => {
    await assertVendorOwnsOrderLine(tx, input.orderLineId, input.vendorUserId);

    const ok = await doTransitionOrderLine(tx, {
      orderLineId: input.orderLineId,
      from: "waitingForPickup",
      to: "renting",
      reason: "vendor_handed_over",
    });
    if (!ok) throw new ConflictError("Order line tidak dalam status waitingForPickup");
  });
}

/**
 * Vendor hands the item to the courier (`waitingForDelivery -> outForDelivery`). A pure
 * status transition per this fase's scope — there is no real courier integration yet
 * (Fase 7); the further `outForDelivery -> renting` hop (courier confirms delivery) is
 * that integration's trigger to fire, not a vendor action.
 */
export async function outForDelivery(
  db: Database,
  input: { orderLineId: string; vendorUserId: string },
): Promise<void> {
  await db.transaction(async (tx) => {
    await assertVendorOwnsOrderLine(tx, input.orderLineId, input.vendorUserId);

    const ok = await doTransitionOrderLine(tx, {
      orderLineId: input.orderLineId,
      from: "waitingForDelivery",
      to: "outForDelivery",
      reason: "vendor_dispatched",
    });
    if (!ok) throw new ConflictError("Order line tidak dalam status waitingForDelivery");
  });
}

/** Plan §7.2's dispute window: how long a renter has to raise a claim after the item is back. */
export const DISPUTE_WINDOW_HOURS = 72;

/**
 * Vendor inspects the returned item. Stops at `returned` and opens the dispute window —
 * it does NOT complete the order.
 *
 * This is the Fase 8 review's C1, resolved as option (a). Previously this ran
 * `renting -> returned -> completed` in one transaction, which left the 72-hour dispute
 * window with no state to live in: a dispute may only be opened from `returned` (plan §9's
 * transition table), and `returned` never existed for an observable instant. The renter
 * could never raise a claim.
 *
 * `completed` now means "settled" rather than "inspected", which is also what §7.2 assumes
 * when it releases funds on it. `settle-completed-orders` performs `returned -> completed`
 * once the window closes with no dispute open, releasing vendor funds and the deposit in
 * the same transaction.
 *
 * Still no ledger change here: `vendor_pending` stays put until that job runs (§7.2).
 */
export async function inspectAndFinish(
  db: Database,
  input: { orderLineId: string; vendorUserId: string; now?: Date },
): Promise<{ disputeWindowEndsAt: Date }> {
  const now = input.now ?? new Date();
  const disputeWindowEndsAt = addHours(now, DISPUTE_WINDOW_HOURS);

  return db.transaction(async (tx) => {
    await assertVendorOwnsOrderLine(tx, input.orderLineId, input.vendorUserId);

    const arrived = await doTransitionOrderLine(tx, {
      orderLineId: input.orderLineId,
      from: "renting",
      to: "returned",
      reason: "item_returned",
    });
    if (!arrived) throw new ConflictError("Order line tidak dalam status renting");

    await tx
      .update(orderLine)
      .set({ disputeWindowEndsAt, updatedAt: now })
      .where(eq(orderLine.id, input.orderLineId));

    return { disputeWindowEndsAt };
  });
}

/**
 * Renter cancels their own line, refunded per the frozen `cancellation_policy_tier` (plan
 * §7.1) — never a hardcoded percentage. Legal from any pre-rental status; once `renting`
 * has started this is no longer a cancellation (plan §9's window ends there).
 *
 * The origin status is read, then the guarded transition is attempted FROM that exact
 * value (not a static constant, since which statuses are legal here depends on run-time
 * state) — if a concurrent vendor action moves the line between the read and the write,
 * the guarded UPDATE reports failure and this re-reads once before giving up, rather than
 * computing a refund (in particular `vendorConfirmed`) against data already known stale.
 */
export async function renterCancel(
  db: Database,
  input: { orderLineId: string; renterId: string; now?: Date },
): Promise<Rupiah> {
  const now = input.now ?? new Date();

  return db.transaction(async (tx) => {
    const [initial] = await tx.select().from(orderLine).where(eq(orderLine.id, input.orderLineId));
    if (!initial) throw new NotFoundError("orderLine", input.orderLineId);

    const [orderRow] = await tx
      .select({ renterId: order.renterId })
      .from(order)
      .where(eq(order.id, initial.orderId));
    if (!orderRow) throw new NotFoundError("order", initial.orderId);
    if (orderRow.renterId !== input.renterId) {
      throw new UnauthorizedError("Order ini bukan milik renter ini");
    }

    /**
     * `doTransitionOrderLine` asserts its `from` statically (it exists to catch a CALLER
     * typo, per its own doc comment) and THROWS `IllegalTransitionError` — an English,
     * developer-facing message — for any `from` that can never legally reach `to`. Cancel's
     * `from` is not a static constant, it is whatever `line.status` is read as, so a race
     * that lands on a genuinely non-cancellable status (e.g. the vendor's fulfillment
     * reaches `renting` between preview and confirm) is a normal, expected outcome here,
     * not a caller bug — and must fall through to the informative Indonesian `ConflictError`
     * below like every other rejection in this file, not leak that raw assertion message to
     * the renter's toast. Checking `canTransition` before every attempt keeps
     * `doTransitionOrderLine` from ever seeing a statically-illegal pair from this call site.
     */
    let line = initial;
    let ok =
      canTransition(line.status, "cancelled") &&
      (await doTransitionOrderLine(tx, {
        orderLineId: input.orderLineId,
        from: line.status,
        to: "cancelled",
        reason: "renter_cancelled",
      }));

    if (!ok) {
      const [fresh] = await tx.select().from(orderLine).where(eq(orderLine.id, input.orderLineId));
      if (!fresh) throw new NotFoundError("orderLine", input.orderLineId);
      line = fresh;
      ok =
        canTransition(line.status, "cancelled") &&
        (await doTransitionOrderLine(tx, {
          orderLineId: input.orderLineId,
          from: line.status,
          to: "cancelled",
          reason: "renter_cancelled",
        }));
    }

    if (!ok) {
      throw new ConflictError(`Order line dengan status '${line.status}' tidak bisa dibatalkan renter`);
    }

    /**
     * Nothing was ever captured for a line still `awaitingPayment` at cancel time —
     * `handlePaymentSucceededWebhook` is the only place a `payment_capture` transaction is
     * posted, and it always moves the line to `awaitingConfirmation` in the same step.
     * Running `refundOrderLine` anyway would reverse obligations that were never created
     * and credit `renter_balance` with money nobody paid. `doAutoCancelOrderLine` (the
     * system path) already guards this exact case with `orderHasCapture` before its own
     * `refundOrderLine` call; this mirrors it rather than inventing a second check.
     */
    if (!(await orderHasCapture(tx, line.orderId))) {
      await releaseLineReservation(tx, line.id, now);
      return 0n;
    }

    const vendorConfirmed = hasVendorConfirmed(line.status);
    return refundOrderLine(tx, { line, cancelledBy: "renter", vendorConfirmed, now });
  });
}

/**
 * Read-only preview of what `renterCancel` would refund RIGHT NOW — the number a renter
 * sees before confirming the cancel button (UI plan §12).
 *
 * Calls the EXACT functions `refundOrderLine` calls — `loadCancellationPolicyForLine`,
 * `hasVendorConfirmed`, `computeRefund`, `lineRefundEntries` — off the line's frozen
 * pricing snapshot, never a second formula. This is not a stylistic preference:
 * `computeRefund`'s own `.total` field is NOT the amount that actually gets credited
 * whenever the line carries a promo discount, because `computeRefund` has no notion of
 * promo at all — it reverses the line's GROSS rent by percentage. `lineRefundEntries` is
 * what nets that against the vendor's and platform's actual shares (and against what the
 * renter paid, which was already net of the discount), and it is the only path that ends
 * up correct. Verified empirically: a 100%-tier cancellation with a Rp 50.000 promo
 * discount previews `breakdown.total = 225.000` under `computeRefund` alone against an
 * actual credited amount of `175.000` — a Rp 50.000 overstatement, exactly the discount.
 *
 * The percent/rent/fee/delivery/deposit breakdown fields are still informational display
 * data (e.g. "50% dari sewa dikembalikan") — only `.total` is overridden to the real figure.
 */
export async function previewRenterCancelRefund(
  executor: Executor,
  input: { orderLineId: string; renterId: string; now?: Date },
): Promise<RefundBreakdown> {
  const now = input.now ?? new Date();

  const zero: RefundBreakdown = {
    refundPercent: 0,
    rentRefund: 0n,
    renterFeeRefund: 0n,
    deliveryRefund: 0n,
    depositRefund: 0n,
    courierCancelFee: 0n,
    total: 0n,
  };

  const [line] = await executor.select().from(orderLine).where(eq(orderLine.id, input.orderLineId));
  if (!line) throw new NotFoundError("orderLine", input.orderLineId);

  const [orderRow] = await executor
    .select({ renterId: order.renterId })
    .from(order)
    .where(eq(order.id, line.orderId));
  if (!orderRow) throw new NotFoundError("order", line.orderId);
  if (orderRow.renterId !== input.renterId) {
    throw new UnauthorizedError("Order ini bukan milik renter ini");
  }

  // Mirrors `renterCancel`'s own two guards, without mutating anything.
  if (!canTransition(line.status, "cancelled")) return zero;
  if (!(await orderHasCapture(executor, line.orderId))) return zero;

  const policy = await loadCancellationPolicyForLine(executor, line.cancellationPolicyId);
  // F1 + D4 — the preview must read the SAME anchor and the SAME ceiling `refundOrderLine`
  // does, or a rescheduled line would advertise a number it will not pay.
  const hoursBeforeStart = diffHours(line.refundAnchorAt, now);
  const vendorConfirmed = hasVendorConfirmed(line.status);

  const breakdown = computeRefund({
    policy,
    captured: {
      rentSubtotal: line.rentSubtotal,
      renterFee: line.renterFee,
      deliveryFee: line.deliveryFee,
      deposit: line.depositTotal,
    },
    cancelledBy: "renter",
    vendorConfirmed,
    hoursBeforeStart,
  });

  const entries = lineRefundEntries({
    storeId: line.storeId,
    orderLineId: line.id,
    renterId: orderRow.renterId,
    rentSubtotal: line.rentSubtotal,
    renterFee: line.renterFee,
    vendorFee: line.vendorFee,
    promoDiscountBornByPlatform: line.promoDiscountBornByPlatform,
    promoDiscountBornByVendor: line.promoDiscount - line.promoDiscountBornByPlatform,
    capturedTotal: line.capturedTotal,
    refund: breakdown,
  });

  const raw = -(entries.find((entry) => entry.kind === "renter_balance")?.amount ?? 0n);
  const total = clampRefund(raw, [line.refundedTotal], line.capturedTotal);

  return { ...breakdown, total };
}

export { captureEntriesForLeg, mergeEntries };
