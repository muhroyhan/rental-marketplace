import { NextResponse } from "next/server";
import { z } from "zod";
import { db } from "@/db/client";
import { AppError, UnauthorizedError } from "@/lib/errors";
import { handleDeliveryWebhook } from "@/modules/delivery/service";
import { assertCourierWebhookAuthorized } from "@/modules/delivery/webhook-auth";

/**
 * Courier status webhook (plan §10: `/api/webhooks/courier`). Structured exactly like
 * `api/webhooks/payment/route.ts`: parse the body with zod, call the service, map `AppError`
 * to a 4xx — nothing else.
 *
 * Everything that makes this correct already lived in `handleDeliveryWebhook` and was
 * unreachable without this file: idempotency by synthesised `providerReference:rawStatus`,
 * the Biteship status mapping, and the monotonic `applyShipmentStatus` guard that refuses a
 * regressing status. Before this route existed the only thing that could advance a shipment
 * at runtime was `/dev/simulator`, which is disabled in production — so in a real
 * deployment courier callbacks had nowhere to land.
 *
 * `mock` is accepted alongside `biteship` because `shipment.provider` records which driver
 * booked the shipment, and `handleDeliveryWebhook` looks the row up by that pair. A mock
 * shipment can therefore only be advanced by a `mock` callback — the provider field is a
 * lookup key here, not a trust level.
 */
const bodySchema = z
  .object({
    provider: z.enum(["biteship", "mock"]).default("biteship"),
    /** The courier's own handle for the shipment, stored as `shipment.provider_reference`. */
    providerReference: z.string().min(1),
    /** Raw provider vocabulary — mapped to our `ShipmentStatus` inside the service. */
    rawStatus: z.string().min(1),
  })
  .strict();

export async function POST(request: Request) {
  try {
    assertCourierWebhookAuthorized(request);
  } catch (error) {
    if (error instanceof UnauthorizedError) {
      return NextResponse.json({ error: error.message, code: error.code }, { status: 401 });
    }
    throw error;
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "Body bukan JSON yang valid" }, { status: 400 });
  }

  const parsed = bodySchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json({ error: parsed.error.flatten() }, { status: 400 });
  }

  try {
    const outcome = await handleDeliveryWebhook(db, parsed.data);
    return NextResponse.json(outcome);
  } catch (error) {
    if (error instanceof AppError) {
      return NextResponse.json({ error: error.message, code: error.code }, { status: 400 });
    }
    throw error;
  }
}
