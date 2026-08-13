import { and, desc, eq, inArray, lte } from "drizzle-orm";
import type { Database, Executor, Tx } from "@/db/executor";
import { paymentIntent, webhookEvent, debtClaim } from "@/db/schema/payment";
import { order, orderLine, rescheduleRequest } from "@/db/schema/order";
import { reservation } from "@/db/schema/availability";
import { ConflictError, NotFoundError, UnauthorizedError, ValidationError } from "@/lib/errors";
import type { Rupiah } from "@/lib/money";
import { sqlStateOf, SQLSTATE } from "@/modules/availability/policy";
import { doConfirmHold, withSerializableRetry } from "@/modules/availability/service";
import { postLedgerTransaction } from "@/modules/ledger/service";
import {
  captureEntriesForLeg,
  doCancelOrder,
  doTransitionOrderLine,
  loadOrderObligations,
  mergeEntries,
} from "@/modules/order/service";
import { doApplyRescheduleRequest } from "@/modules/order/reschedule";
import { settleDebtFromBalance } from "./debt";
import {
  GatewayTimeoutError,
  type PaymentGateway,
} from "@/integrations/payment/gateway";

/**
 * Call the gateway OUTSIDE any transaction and record the reference (review A5/B2).
 *
 * Checkout commits at `pending` precisely so this can happen here: the retried checkout
 * closure must stay pure DB work, or a `40001` retry mints a second Snap token. The
 * idempotency key is `payment_intent.id` — stable across retries and still meaningful
 * after the cart has been converted (review C3).
 */
export async function requestGatewayCharge(
  db: Database,
  gateway: PaymentGateway,
  paymentIntentId: string,
): Promise<{ state: "awaiting_gateway" | "pending"; reference?: string }> {
  const [intent] = await db
    .select()
    .from(paymentIntent)
    .where(eq(paymentIntent.id, paymentIntentId));
  if (!intent) throw new NotFoundError("paymentIntent", paymentIntentId);

  if (intent.gatewayPortion === 0n) {
    // Fully funded from balance — nothing to charge.
    await db
      .update(paymentIntent)
      .set({ state: "awaiting_gateway", updatedAt: new Date() })
      .where(eq(paymentIntent.id, paymentIntentId));
    return { state: "awaiting_gateway" };
  }

  try {
    const result = await gateway.createCharge({
      idempotencyKey: intent.id,
      orderId: intent.orderId,
      amount: intent.gatewayPortion,
    });

    await db
      .update(paymentIntent)
      .set({ state: "awaiting_gateway", gatewayReference: result.reference, updatedAt: new Date() })
      .where(eq(paymentIntent.id, paymentIntentId));

    return { state: "awaiting_gateway", reference: result.reference };
  } catch (error) {
    if (error instanceof GatewayTimeoutError) {
      /**
       * Unknown, not failed. The intent stays `pending` with the balance still HELD (not
       * debited), so both endings remain reachable: a webhook may still arrive and
       * capture it, or expiry releases the hold. Deciding either way here is what
       * produces double-credits (review C1).
       */
      return { state: "pending" };
    }
    throw error;
  }
}

/**
 * "Bayar lagi" — retire the live intent before minting a new one (review C5).
 *
 * The partial unique index `payment_intent_one_active_checkout` makes skipping this an
 * error rather than a silent second capture. If the retired intent's charge succeeds later,
 * its webhook finds state `cancelled` and takes the compensating-refund path.
 *
 * Scoped to `purpose = 'checkout'` (D3): this is the renter re-paying for their order, and
 * without the filter it would happily retire an in-flight reschedule intent and re-mint it
 * as a checkout intent — carrying the reschedule's amount onto the order as a whole.
 */
export async function retryPayment(
  db: Database,
  input: { orderId: string; renterId: string; now?: Date },
): Promise<string> {
  const now = input.now ?? new Date();

  return db.transaction(async (tx) => {
    /**
     * Review R2.3 — this cancels the live payment intent and mints a replacement, and used to
     * take no renter identity at all: any `orderId` would do. The action's `assertOwnsOrder`
     * was the only guard. Checked inside the transaction, alongside the `FOR UPDATE` below, so
     * the ownership we verified is the ownership that still holds when we write.
     */
    const [orderRow] = await tx
      .select({ renterId: order.renterId })
      .from(order)
      .where(eq(order.id, input.orderId));
    if (!orderRow) throw new NotFoundError("order", input.orderId);
    if (orderRow.renterId !== input.renterId) {
      throw new UnauthorizedError("Order ini bukan milik renter ini");
    }

    const [current] = await tx
      .select()
      .from(paymentIntent)
      .where(
        and(
          eq(paymentIntent.orderId, input.orderId),
          eq(paymentIntent.purpose, "checkout"),
          inArray(paymentIntent.state, ["pending", "awaiting_gateway", "failed", "cancelled", "expired"]),
        ),
      )
      .orderBy(desc(paymentIntent.createdAt))
      .limit(1)
      .for("update");
    if (!current) throw new ConflictError("Tidak ada payment intent aktif untuk order ini");

    const payableLines = await tx
      .select({ id: orderLine.id })
      .from(orderLine)
      .where(and(eq(orderLine.orderId, input.orderId), eq(orderLine.status, "awaitingPayment")));
    if (payableLines.length === 0) {
      throw new ConflictError("Pesanan ini tidak lagi dapat dibayar ulang");
    }

    if (current.state === "pending" || current.state === "awaiting_gateway") {
      await tx
        .update(paymentIntent)
        .set({ state: "cancelled", updatedAt: now })
        .where(eq(paymentIntent.id, current.id));
    }

    const [replacement] = await tx
      .insert(paymentIntent)
      .values({
        orderId: current.orderId,
        purpose: "checkout",
        state: "pending",
        amount: current.amount,
        balancePortion: current.balancePortion,
        gatewayPortion: current.gatewayPortion,
        expiresAt: current.expiresAt,
      })
      .returning({ id: paymentIntent.id });

    return replacement.id;
  });
}

export type WebhookOutcome =
  | { status: "duplicate" }
  | { status: "captured"; orderId: string }
  | { status: "order_already_closed"; orderId: string; refunded: Rupiah }
  | { status: "inventory_lost"; orderId: string; refunded: Rupiah }
  | { status: "intent_not_active"; orderId: string; refunded: Rupiah };

/**
 * Payment-succeeded webhook.
 *
 * Ordering is the whole point here (review D1). A7 protects the RESERVATION, but on its
 * own it happily re-acquires a slot for an order that auto-cancel already killed, reports
 * success, and leaves money captured against a dead order holding live inventory. So the
 * ORDER is the authority: transition it first under a guard, and only touch the
 * reservation if that guard passed.
 */
export async function handlePaymentSucceededWebhook(
  db: Database,
  input: {
    provider: string;
    providerEventId: string;
    paymentIntentId: string;
    payload?: string;
    now?: Date;
  },
): Promise<WebhookOutcome> {
  const now = input.now ?? new Date();

  // --- 1. De-duplicate at the DB, not in the handler (review C4) ----------
  try {
    await db.insert(webhookEvent).values({
      provider: input.provider,
      providerEventId: input.providerEventId,
      payload: input.payload,
    });
  } catch (error) {
    if (sqlStateOf(error) === SQLSTATE.UNIQUE_VIOLATION) return { status: "duplicate" };
    throw error;
  }

  const outcome = await withSerializableRetry(db, async (tx) => {
    const [intent] = await tx
      .select()
      .from(paymentIntent)
      .where(eq(paymentIntent.id, input.paymentIntentId));
    if (!intent) throw new NotFoundError("paymentIntent", input.paymentIntentId);

    const [orderRow] = await tx.select().from(order).where(eq(order.id, intent.orderId));
    if (!orderRow) throw new NotFoundError("order", intent.orderId);

    if (intent.state === "succeeded") {
      return { status: "captured" as const, orderId: orderRow.id };
    }

    /**
     * D1 — branch on PURPOSE before anything else reads the order's lines.
     *
     * The checkout path below identifies what to capture by finding lines in
     * `awaitingPayment`. A reschedule top-up has none: the line it belongs to is confirmed
     * and mid-fulfilment, and `awaitingReschedulePayment` is dormant by design (E1). So the
     * old code found zero payable lines, concluded the order was already closed, REFUNDED
     * the renter's top-up and cancelled the intent — reporting success the whole way.
     *
     * Not a wider filter on that `payable` list: one function would then be driving two
     * different money machines, and every change to either would drag the other along.
     */
    if (intent.purpose === "reschedule") {
      return captureRescheduleTopUp(tx, { intent, orderId: orderRow.id, now });
    }

    // --- 2. ORDER FIRST, under a guard (review D1) ------------------------
    // The order outranks the intent here, deliberately. Cancelling an order also retires
    // its intent, so checking the intent first would report `intent_not_active` and never
    // exercise the guard that actually protects against resurrecting a dead order.
    const lines = await tx
      .select({ id: orderLine.id, status: orderLine.status })
      .from(orderLine)
      .where(eq(orderLine.orderId, orderRow.id));

    const payable = lines.filter((line) => line.status === "awaitingPayment");
    if (payable.length === 0) {
      // Auto-cancel got here first. Do NOT confirm any hold — that is exactly how a
      // cancelled order ends up holding inventory it paid for.
      const refunded = await refundCapturedGatewayMoney(tx, {
        orderId: orderRow.id,
        renterId: orderRow.renterId,
        amount: intent.gatewayPortion,
        reason: "order sudah ditutup sebelum pembayaran masuk",
      });
      await tx
        .update(paymentIntent)
        .set({ state: "cancelled", updatedAt: now })
        .where(eq(paymentIntent.id, intent.id));
      return { status: "order_already_closed" as const, orderId: orderRow.id, refunded };
    }

    // The intent was retired while the order stayed alive (review C5) — the charge landed
    // anyway, so refund it rather than pretending the webhook never happened.
    if (intent.state === "cancelled" || intent.state === "expired") {
      const refunded = await refundCapturedGatewayMoney(tx, {
        orderId: orderRow.id,
        renterId: orderRow.renterId,
        amount: intent.gatewayPortion,
        reason: "intent tidak aktif saat webhook tiba",
      });
      return { status: "intent_not_active" as const, orderId: orderRow.id, refunded };
    }

    for (const line of payable) {
      await doTransitionOrderLine(tx, {
        orderLineId: line.id,
        from: "awaitingPayment",
        to: "awaitingConfirmation",
        reason: "payment_succeeded",
      });
    }

    // --- 3. Only now the reservations (review A7) -------------------------
    // Deliberately NOT filtered to `hold`/`confirmed`: a hold the cron already released
    // is precisely the A7 case, and filtering it out would skip the re-acquisition and
    // capture money for inventory we no longer have.
    const holds = await tx
      .select({ id: reservation.id, orderLineId: reservation.orderLineId })
      .from(reservation)
      .where(
        inArray(
          reservation.orderLineId,
          lines.map((line) => line.id),
        ),
      );

    for (const hold of holds) {
      const result = await doConfirmHold(tx, {
        reservationId: hold.id,
        orderLineId: hold.orderLineId ?? undefined,
        now,
      });

      if (result.status === "lost") {
        // Review D3: money in, inventory gone. §7.1 already sets the payout for a system
        // cancel at 100%; this is its trigger.
        await doCancelOrder(tx, {
          orderId: orderRow.id,
          reason: "inventory_lost",
          now,
        });
        const refunded = await refundCapturedGatewayMoney(tx, {
          orderId: orderRow.id,
          renterId: orderRow.renterId,
          amount: intent.gatewayPortion,
          reason: "inventory_lost",
        });
        await tx
          .update(paymentIntent)
          .set({ state: "cancelled", updatedAt: now })
          .where(eq(paymentIntent.id, intent.id));
        return { status: "inventory_lost" as const, orderId: orderRow.id, refunded };
      }
    }

    // --- 4. Ledger, one capture per funding source (review B2) ------------
    const obligations = await loadOrderObligations(tx, orderRow.id);
    const captureTotal = intent.balancePortion + intent.gatewayPortion;
    // The debt repayment rides along in the same payment but is NOT part of the order and
    // must never be refunded with it (review E2), so it is settled separately below.
    const debtRows = await tx
      .select()
      .from(debtClaim)
      .where(and(eq(debtClaim.attachedOrderId, orderRow.id), eq(debtClaim.state, "attached")));
    const debtAmount = debtRows.reduce((sum, row) => sum + row.amount, 0n);
    const orderFunding = captureTotal - debtAmount;

    /**
     * P2.1 — a negative gateway leg is a BUG, not a number to clamp.
     *
     * It means the balance leg alone exceeds what the order is worth, which can only happen
     * if a debt was billed against a balance that had already absorbed it. Clamping to zero
     * silently dropped the gateway's real cash from `platform_cash` and left
     * `captureEntriesForLeg` splitting obligations by a negative weight. Fail loudly; the
     * invariant that makes this unreachable is restored by `settleDebtFromBalance`.
     */
    const balanceLeg = intent.balancePortion;
    const rawGatewayLeg = orderFunding - balanceLeg;
    if (rawGatewayLeg < 0n) {
      throw new ValidationError(
        `Leg gateway negatif (${rawGatewayLeg}): balancePortion ${balanceLeg} melebihi nilai order ${orderFunding} (debt ${debtAmount})`,
      );
    }
    const gatewayLeg = rawGatewayLeg;

    if (balanceLeg > 0n) {
      await postLedgerTransaction(tx, {
        kind: "payment_capture",
        orderId: orderRow.id,
        description: "Capture: balance leg",
        entries: mergeEntries(
          captureEntriesForLeg({
            fundingAccount: "renter_balance_reserved",
            fundingScopeId: orderRow.renterId,
            legAmount: balanceLeg,
            captureTotal: orderFunding,
            obligations,
          }),
        ),
      });
    }

    if (gatewayLeg > 0n) {
      await postLedgerTransaction(tx, {
        kind: "payment_capture",
        orderId: orderRow.id,
        description: "Capture: gateway leg",
        entries: mergeEntries(
          captureEntriesForLeg({
            fundingAccount: "platform_cash",
            legAmount: gatewayLeg,
            captureTotal: orderFunding,
            obligations,
          }),
        ),
      });
    }

    // --- 5. Debt settlement, its own transaction (review E2) --------------
    if (debtAmount > 0n) {
      await postLedgerTransaction(tx, {
        kind: "debt_settlement",
        orderId: orderRow.id,
        description: "Pelunasan saldo negatif",
        entries: [
          { kind: "platform_cash", scopeId: null, amount: debtAmount },
          { kind: "renter_balance", scopeId: orderRow.renterId, amount: -debtAmount },
        ],
      });

      await tx
        .update(debtClaim)
        .set({ state: "settled", settledAt: now })
        .where(
          and(eq(debtClaim.attachedOrderId, orderRow.id), eq(debtClaim.state, "attached")),
        );
    }

    await tx
      .update(paymentIntent)
      .set({ state: "succeeded", updatedAt: now })
      .where(eq(paymentIntent.id, intent.id));

    return { status: "captured" as const, orderId: orderRow.id };
  });

  await db
    .update(webhookEvent)
    .set({ processedAt: now })
    .where(
      and(
        eq(webhookEvent.provider, input.provider),
        eq(webhookEvent.providerEventId, input.providerEventId),
      ),
    );

  return outcome;
}

/**
 * The reschedule half of D1: the renter paid the difference the vendor already approved.
 *
 * `doApplyRescheduleRequest` opens with a guarded UPDATE on `reschedule_request.state`, so
 * this is idempotent by construction — a duplicate webhook delivery that slips past the
 * `webhook_event` unique index (a genuinely different `providerEventId` for the same
 * payment, which Midtrans does emit) finds the request already `applied`, moves nothing,
 * and still reports success.
 *
 * A top-up whose request is no longer claimable — vendor's window expired, or the line was
 * cancelled underneath it — is refunded, exactly as the checkout path does for money that
 * arrives against something that can no longer be honoured.
 */
async function captureRescheduleTopUp(
  tx: Tx,
  input: { intent: typeof paymentIntent.$inferSelect; orderId: string; now: Date },
): Promise<WebhookOutcome> {
  const { intent, now } = input;

  const [orderRow] = await tx.select().from(order).where(eq(order.id, input.orderId));
  if (!orderRow) throw new NotFoundError("order", input.orderId);

  const [request] = await tx
    .select({ id: rescheduleRequest.id })
    .from(rescheduleRequest)
    .where(
      and(
        eq(rescheduleRequest.paymentIntentId, intent.id),
        eq(rescheduleRequest.state, "awaitingPayment"),
      ),
    );

  if (!request) {
    const refunded = await refundCapturedGatewayMoney(tx, {
      orderId: input.orderId,
      renterId: orderRow.renterId,
      amount: intent.gatewayPortion,
      reason: "request reschedule sudah tidak menunggu pembayaran",
    });
    await tx
      .update(paymentIntent)
      .set({ state: "cancelled", updatedAt: now })
      .where(eq(paymentIntent.id, intent.id));
    return { status: "order_already_closed" as const, orderId: input.orderId, refunded };
  }

  const applied = await doApplyRescheduleRequest(tx, {
    rescheduleRequestId: request.id,
    from: ["awaitingPayment"],
    now,
  });

  await tx
    .update(paymentIntent)
    .set({ state: "succeeded", updatedAt: now })
    .where(eq(paymentIntent.id, intent.id));

  // `applied === false` means another delivery of this same payment won the guarded UPDATE
  // first. The money is captured exactly once either way — reporting success is correct.
  void applied;
  return { status: "captured" as const, orderId: input.orderId };
}

/**
 * Money arrived for an order that can no longer be honoured. Refund goes to Platform
 * Balance, never back to the source (plan §7.1), so `platform_cash` keeps the cash and
 * the renter gains a claim on it.
 */
async function refundCapturedGatewayMoney(
  tx: Tx,
  input: { orderId: string; renterId: string; amount: Rupiah; reason: string },
): Promise<Rupiah> {
  if (input.amount <= 0n) return 0n;

  await postLedgerTransaction(tx, {
    kind: "refund",
    orderId: input.orderId,
    description: `Refund kompensasi: ${input.reason}`,
    entries: [
      { kind: "platform_cash", scopeId: null, amount: input.amount },
      { kind: "renter_balance", scopeId: input.renterId, amount: -input.amount },
    ],
  });

  await settleDebtFromBalance(tx, input.renterId); // P2.1

  return input.amount;
}

/** Expire intents past their deadline and cancel the orders behind them (review D2). */
export async function expirePaymentIntents(
  db: Database,
  options: { now?: Date } = {},
): Promise<number> {
  const now = options.now ?? new Date();

  /**
   * D2 — `purpose = 'checkout'` ONLY.
   *
   * The loop below calls `doCancelOrder`, which kills every non-terminal line of the order.
   * That is right for an unpaid checkout and catastrophic for anything else: an unpaid
   * reschedule top-up would cancel an order that is already paid, confirmed, possibly
   * already shipped — and for a line in `renting` it would not even get that far, since
   * `renting -> cancelled` is not a legal transition, so the job would throw and Inngest
   * would retry it forever, blocking every other order's expiry behind it.
   *
   * Expiring a reschedule intent is `expire-reschedule-requests`'s job (G1): it closes the
   * request and releases its target hold, and never touches the order.
   */
  const stale = await db
    .select({ id: paymentIntent.id, orderId: paymentIntent.orderId })
    .from(paymentIntent)
    .where(
      and(
        eq(paymentIntent.purpose, "checkout"),
        inArray(paymentIntent.state, ["pending", "awaiting_gateway"]),
        lte(paymentIntent.expiresAt, now),
      ),
    );

  let expired = 0;
  for (const intent of stale) {
    await withSerializableRetry(db, async (tx) => {
      await doCancelOrder(tx, { orderId: intent.orderId, reason: "payment_expired", now });
      await tx
        .update(paymentIntent)
        .set({ state: "expired", updatedAt: now })
        .where(eq(paymentIntent.id, intent.id));
    });
    expired += 1;
  }

  return expired;
}

export async function getPaymentIntent(executor: Executor, paymentIntentId: string) {
  const [row] = await executor
    .select()
    .from(paymentIntent)
    .where(eq(paymentIntent.id, paymentIntentId));
  return row ?? null;
}
