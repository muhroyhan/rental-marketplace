import * as jobs from "./functions";

/**
 * Every scheduled job, in one place.
 *
 * Two things depend on this list being exhaustive: the Inngest route serves it, and
 * `jobs.test.ts` asserts that each entry's cron carries `TZ=Asia/Jakarta` (review G1) and
 * that no two jobs share an id.
 */
export const JOB_REGISTRY = [
  // Availability & payment deadlines
  jobs.expireAvailabilityHolds,
  jobs.expireReschedules,
  jobs.expirePayments,
  // Auto-cancel — plan §9's matrix, split fast/slow (review B1)
  jobs.autoCancelOrdersFast,
  jobs.autoCancelOrders,
  // Status progression — plan §7.3
  jobs.autoUpdateOrderStatusFast,
  jobs.autoUpdateOrderStatus,
  // Money
  jobs.settleCompletedOrders,
  jobs.reconcileWithdrawalsJob,
  jobs.overdueHandler,
  // Identity verification chase
  jobs.autoCancelPendingVerification,
  jobs.autoRemindPendingVerification,
  // Notifications
  jobs.dueDateReminder,
  jobs.waitingForDeliveryNotification,
  jobs.reminderSendProduct,
  jobs.cartReminder,
  // Housekeeping
  jobs.autoUpdatePromoStatus,
  jobs.resetCancelCounter,
] as const;
