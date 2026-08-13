import { db } from "@/db/client";
import { addHours } from "@/lib/time";
import { releaseExpiredHolds } from "@/modules/availability/service";
import { expireRescheduleRequests } from "@/modules/order/reschedule";
import { reconcileWithdrawals } from "@/modules/withdrawal/service";
import { expirePaymentIntents } from "@/modules/payment/service";
import { runAutoCancel } from "@/modules/order/auto-cancel-runner";
import { findSettleableOrderLines, settleOrderLine } from "@/modules/order/settlement";
import { chargeLateFee, findOverdueOrderLines } from "@/modules/order/overdue";
import {
  findPendingVerificationLines,
  resetVendorCancelCounters,
  syncPromoStatuses,
} from "@/modules/order/maintenance";
import {
  findLinesDeliveredByCourier,
  findLinesPastDeliveryThreshold,
  startRenting,
} from "@/modules/order/status-sync";
import {
  findAbandonedCarts,
  findLinesAwaitingDispatch,
  findLinesStartingSoon,
  findRentalsDueSoon,
} from "@/modules/notification/queries";
import { dailyDedupeKey, sendNotification } from "@/modules/notification/service";
import { doAutoCancelOrderLine } from "@/modules/order/service";
import { withSerializableRetry } from "@/modules/availability/service";
import { defineCronJob } from "./define";
import { SCHEDULES } from "./schedule";

/**
 * Fase 8's job bodies.
 *
 * Every one of these is a thin wrapper: it decides WHEN, the service layer decides WHAT
 * (plan §3's rule for route handlers, applied to jobs for the same reason). That is also
 * what makes them testable — the tests exercise the service functions directly rather than
 * standing up an Inngest runtime.
 *
 * Two conventions hold throughout:
 * - Every schedule comes from `SCHEDULES`, so it carries `TZ=Asia/Jakarta` (review G1).
 * - No job treats "someone else already did it" as an error. Inngest retries failed steps,
 *   so throwing on a lost race would retry forever against a row that is already correct
 *   (review B4).
 */

// ---------------------------------------------------------------------------
// Availability & payment deadlines
// ---------------------------------------------------------------------------

export const expireAvailabilityHolds = defineCronJob(
  { id: "expire-availability-holds", cron: SCHEDULES.expireHolds },
  async ({ step }) => {
    const released = await step.run("release-expired-holds", () => releaseExpiredHolds(db));
    return { released };
  },
);

/**
 * P1.5 — chase payouts nobody heard back about.
 *
 * A payout is the one operation the platform cannot reverse on its own, so a lost webhook or
 * an unresolved timeout would otherwise freeze a vendor's money indefinitely with no alarm.
 * Hourly is enough: this is a backstop for a webhook that did not arrive, not the primary
 * path, and asking a provider about every in-flight transfer every ten minutes is rude.
 */
export const reconcileWithdrawalsJob = defineCronJob(
  { id: "reconcile-withdrawals", cron: SCHEDULES.hourly },
  async ({ step }) => {
    const result = await step.run("reconcile-withdrawals", () => reconcileWithdrawals(db));
    return result;
  },
);

/**
 * G1 — the reschedule half of hold expiry, which `expire-availability-holds` deliberately
 * skips. It owns BOTH the request row and its target hold, because releasing one without
 * the other leaves a request believing it holds inventory that has already been re-sold.
 *
 * Same cadence as the generic sweep: a reschedule's target is ordinary inventory sitting
 * idle, and the longer it stays claimed the longer nobody else can book it.
 */
export const expireReschedules = defineCronJob(
  { id: "expire-reschedule-requests", cron: SCHEDULES.expireHolds },
  async ({ step }) => {
    const expired = await step.run("expire-reschedule-requests", () =>
      expireRescheduleRequests(db),
    );
    return { expired };
  },
);

/**
 * The `awaitingPayment` column of plan §9's matrix.
 *
 * Not re-derived here: review D2 made `payment_intent.expires_at` the single source of
 * that deadline so the hold and the order can never drift apart, and
 * `expirePaymentIntents` already cancels against it. Computing "2 hours from order" a
 * second time would recreate exactly the second clock D2 removed.
 */
export const expirePayments = defineCronJob(
  { id: "expire-payment-intents", cron: SCHEDULES.fastSweep },
  async ({ step }) => {
    const expired = await step.run("expire-intents", () => expirePaymentIntents(db));
    return { expired };
  },
);

// ---------------------------------------------------------------------------
// Auto-cancel (plan §9 matrix) — fast and slow lane (review B1)
// ---------------------------------------------------------------------------

export const autoCancelOrdersFast = defineCronJob(
  { id: "auto-cancel-orders-fast", cron: SCHEDULES.fastSweep },
  async ({ step }) => {
    const summary = await step.run("auto-cancel-fast", () => runAutoCancel(db, { lane: "fast" }));
    return { ...summary, refunded: summary.refunded.toString() };
  },
);

export const autoCancelOrders = defineCronJob(
  { id: "auto-cancel-orders", cron: SCHEDULES.hourly },
  async ({ step }) => {
    const summary = await step.run("auto-cancel-slow", () => runAutoCancel(db, { lane: "slow" }));
    return { ...summary, refunded: summary.refunded.toString() };
  },
);

// ---------------------------------------------------------------------------
// Order status progression (plan §7.3) — courier authoritative, cron fallback
// ---------------------------------------------------------------------------

async function advanceDeliveredLines(lane: "fast" | "slow", now = new Date()) {
  // Courier-confirmed deliveries first: they are authoritative, the timer is only a
  // fallback for when no callback ever arrives (review B4/D3).
  const delivered = await findLinesDeliveredByCourier(db);
  let transitioned = 0;
  for (const orderLineId of delivered) {
    const result = await startRenting(db, { orderLineId, trigger: "courier" });
    if (result.transitioned) transitioned += 1;
  }

  const overdue = await findLinesPastDeliveryThreshold(db, { now, lane });
  for (const orderLineId of overdue) {
    const result = await startRenting(db, { orderLineId, trigger: "cron" });
    if (result.transitioned) transitioned += 1;
  }

  return { examined: delivered.length + overdue.length, transitioned };
}

export const autoUpdateOrderStatusFast = defineCronJob(
  { id: "auto-update-order-status-instant", cron: SCHEDULES.fastSweep },
  async ({ step }) => step.run("advance-fast", () => advanceDeliveredLines("fast")),
);

export const autoUpdateOrderStatus = defineCronJob(
  { id: "auto-update-order-status", cron: SCHEDULES.hourly },
  async ({ step }) => step.run("advance-slow", () => advanceDeliveredLines("slow")),
);

// ---------------------------------------------------------------------------
// Settlement (plan §7.2) — vendor funds + deposit, one transaction (review C4)
// ---------------------------------------------------------------------------

export const settleCompletedOrders = defineCronJob(
  { id: "settle-completed-orders", cron: SCHEDULES.hourly },
  async ({ step }) => {
    const lineIds = await step.run("find-settleable", () => findSettleableOrderLines(db, new Date()));

    let settled = 0;
    for (const orderLineId of lineIds) {
      const result = await step.run(`settle-${orderLineId}`, () =>
        settleOrderLine(db, { orderLineId }),
      );
      if (result.status === "settled") settled += 1;
    }

    return { examined: lineIds.length, settled };
  },
);

// ---------------------------------------------------------------------------
// Overdue rentals (plan §10 `overdue-handler`)
// ---------------------------------------------------------------------------

export const overdueHandler = defineCronJob(
  { id: "overdue-handler", cron: SCHEDULES.at09 },
  async ({ step }) => {
    const now = new Date();
    const lineIds = await step.run("find-overdue", () => findOverdueOrderLines(db, now));

    let charged = 0;
    for (const orderLineId of lineIds) {
      const result = await step.run(`late-fee-${orderLineId}`, () =>
        chargeLateFee(db, { orderLineId, now }),
      );
      if (result.status === "charged") charged += 1;
    }

    return { examined: lineIds.length, charged };
  },
);

// ---------------------------------------------------------------------------
// Identity verification chase (plan §10)
// ---------------------------------------------------------------------------

export const autoCancelPendingVerification = defineCronJob(
  { id: "auto-cancel-pending-verification", cron: SCHEDULES.at09 },
  async ({ step }) => {
    const now = new Date();
    const lines = await step.run("find-stale-verification", () =>
      findPendingVerificationLines(db, { olderThan: addHours(now, -48) }),
    );

    let cancelled = 0;
    for (const line of lines) {
      const result = await step.run(`cancel-${line.id}`, () =>
        withSerializableRetry(db, (tx) =>
          doAutoCancelOrderLine(tx, {
            orderLineId: line.id,
            expectedStatus: "pendingVerification",
            anchor: "orderCreatedAt",
            anchorCutoff: addHours(now, -48),
            reason: "identity_not_verified",
            now,
          }),
        ),
      );
      if (result.status === "cancelled") cancelled += 1;
    }

    return { examined: lines.length, cancelled };
  },
);

export const autoRemindPendingVerification = defineCronJob(
  { id: "auto-remind-pending-verification", cron: SCHEDULES.at19 },
  async ({ step }) => {
    const now = new Date();
    const lines = await step.run("find-pending-verification", () =>
      findPendingVerificationLines(db, { olderThan: addHours(now, -12) }),
    );

    let sent = 0;
    for (const line of lines) {
      // Not time-critical enough for WA (plan §2's examples are due-date/order-confirmed) — in-app + email.
      const result = await step.run(`remind-${line.id}`, () =>
        sendNotification(db, {
          recipientId: line.renterId,
          category: "normal",
          subject: "Lengkapi verifikasi identitas",
          message: `Lengkapi verifikasi identitas untuk order line ${line.id}`,
          dedupeKeyBase: dailyDedupeKey("remind-pending-verification", line.id, now),
        }),
      );
      if (result.inApp.sent) sent += 1;
    }

    return { examined: lines.length, sent };
  },
);

// ---------------------------------------------------------------------------
// Notifications — every one goes through `dispatchOnce` (review E1)
// ---------------------------------------------------------------------------

export const dueDateReminder = defineCronJob(
  { id: "due-date-reminder", cron: SCHEDULES.at08 },
  async ({ step }) => {
    const now = new Date();
    const lines = await step.run("find-due-soon", () => findRentalsDueSoon(db, { now }));

    let sent = 0;
    for (const line of lines) {
      // Plan §2 names "reminder due date" explicitly as a WA-utility event — critical + time-sensitive.
      const result = await step.run(`due-${line.orderLineId}`, () =>
        sendNotification(db, {
          recipientId: line.renterId,
          category: "critical",
          subject: "Sewa segera berakhir",
          message: `Sewa ${line.orderLineId} berakhir dalam 24 jam`,
          dedupeKeyBase: dailyDedupeKey("due-date-reminder", line.orderLineId, now),
        }),
      );
      if (result.inApp.sent) sent += 1;
    }

    return { examined: lines.length, sent };
  },
);

export const waitingForDeliveryNotification = defineCronJob(
  { id: "waiting-for-delivery-notification", cron: SCHEDULES.at06 },
  async ({ step }) => {
    const now = new Date();
    const lines = await step.run("find-awaiting-dispatch", () => findLinesAwaitingDispatch(db));

    let sent = 0;
    for (const line of lines) {
      // Recipient is `storeId`, not a `user.id` (never resolved to the owner in Fase 8,
      // out of scope to fix here) — `sendNotification` degrades to in-app only, same
      // observable behaviour as before this bucket.
      const result = await step.run(`dispatch-${line.orderLineId}`, () =>
        sendNotification(db, {
          recipientId: line.storeId,
          category: "normal",
          subject: "Pesanan menunggu dikirim",
          message: `Order line ${line.orderLineId} menunggu dikirim`,
          dedupeKeyBase: dailyDedupeKey("waiting-for-delivery", line.orderLineId, now),
        }),
      );
      if (result.inApp.sent) sent += 1;
    }

    return { examined: lines.length, sent };
  },
);

export const reminderSendProduct = defineCronJob(
  { id: "reminder-send-product", cron: SCHEDULES.at00 },
  async ({ step }) => {
    const now = new Date();
    const lines = await step.run("find-starting-soon", () => findLinesStartingSoon(db, { now }));

    let sent = 0;
    for (const line of lines) {
      // Same storeId-as-recipient quirk as `waiting-for-delivery-notification` above.
      const result = await step.run(`send-product-${line.orderLineId}`, () =>
        sendNotification(db, {
          recipientId: line.storeId,
          category: "normal",
          subject: "Sewa mulai hari ini",
          message: `Sewa untuk order line ${line.orderLineId} mulai hari ini`,
          dedupeKeyBase: dailyDedupeKey("reminder-send-product", line.orderLineId, now),
        }),
      );
      if (result.inApp.sent) sent += 1;
    }

    return { examined: lines.length, sent };
  },
);

export const cartReminder = defineCronJob(
  { id: "cart-reminder", cron: SCHEDULES.weeklySunday20 },
  async ({ step }) => {
    const now = new Date();
    const carts = await step.run("find-abandoned-carts", () => findAbandonedCarts(db, { now }));

    let sent = 0;
    for (const entry of carts) {
      // Marketing-shaped, not urgent — in-app + email, never WA (plan §2's "no blast WA" rule).
      const result = await step.run(`cart-${entry.cartId}`, () =>
        sendNotification(db, {
          recipientId: entry.renterId,
          category: "normal",
          subject: "Keranjang menunggu",
          message: `Masih ada barang di keranjang ${entry.cartId}`,
          // Weekly job, but keyed by day: a same-week retry dedupes, next Sunday does not.
          dedupeKeyBase: dailyDedupeKey("cart-reminder", entry.cartId, now),
        }),
      );
      if (result.inApp.sent) sent += 1;
    }

    return { examined: carts.length, sent };
  },
);

// ---------------------------------------------------------------------------
// Housekeeping
// ---------------------------------------------------------------------------

export const autoUpdatePromoStatus = defineCronJob(
  { id: "auto-update-promo-status", cron: SCHEDULES.at01 },
  async ({ step }) => step.run("sync-promo-statuses", () => syncPromoStatuses(db)),
);

export const resetCancelCounter = defineCronJob(
  { id: "reset-cancel-counter", cron: SCHEDULES.yearly },
  async ({ step }) => step.run("reset-counters", () => resetVendorCancelCounters(db)),
);
