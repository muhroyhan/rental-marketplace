import type { Database } from "@/db/executor";
import { UnauthorizedError } from "@/lib/errors";
import { env } from "@/env";
import { createId } from "@/lib/id";
import { handlePaymentSucceededWebhook, type WebhookOutcome } from "./service";

/**
 * `/dev/payment-simulator` — the payment counterpart to `modules/delivery/simulator`.
 * Only `MockGateway` exists in M1 (no real Midtrans adapter), so nothing external will ever
 * POST the success webhook; without this the checkout happy path cannot be completed at all.
 *
 * Guarded HERE rather than only at the route, for the same reason the delivery simulator is:
 * the route is a thin wrapper (plan §3), so enforcement has to live somewhere a unit test
 * can reach without booting a server.
 */
export function assertPaymentSimulatorEnabled(nodeEnv: string = env.NODE_ENV): void {
  if (nodeEnv === "production") {
    throw new UnauthorizedError("/dev/payment-simulator dinonaktifkan di production");
  }
}

/**
 * Drive one payment intent to `succeeded` through the REAL webhook handler — the same
 * function `/api/webhooks/payment` calls, so a simulated capture is written identically to a
 * provider-driven one (idempotency, ledger entries, hold confirmation and all). A fresh
 * `providerEventId` per call keeps the handler's DB-level de-duplication meaningful instead
 * of making every simulated call look like a replay.
 */
export async function simulatePaymentSucceeded(
  db: Database,
  input: { paymentIntentId: string; now?: Date; nodeEnv?: string },
): Promise<WebhookOutcome> {
  assertPaymentSimulatorEnabled(input.nodeEnv);

  return handlePaymentSucceededWebhook(db, {
    provider: "mock",
    providerEventId: `mock-${createId()}`,
    paymentIntentId: input.paymentIntentId,
    payload: JSON.stringify({ simulated: true }),
    now: input.now,
  });
}
