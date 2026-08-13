import { NextResponse } from "next/server";
import { z } from "zod";
import { db } from "@/db/client";
import { AppError } from "@/lib/errors";
import { handlePaymentSucceededWebhook } from "@/modules/payment/service";

/**
 * Payment-succeeded webhook. One of the few non-Server-Action routes the UI plan allows: a
 * payment provider POSTs here, and a provider cannot call a Server Action.
 *
 * Parsing + call service only (plan §3) — idempotency (by `providerEventId`, enforced at the
 * DB), ordering against auto-cancel, and the compensating-refund paths all live in
 * `handlePaymentSucceededWebhook`, where they are tested without a server.
 *
 * No signature verification in M1: only `MockGateway` exists, so there is no shared secret to
 * verify against yet. A real gateway adapter must add its own signature check ahead of this
 * handler before it is exposed to the internet.
 */
const bodySchema = z.object({
  provider: z.string().min(1),
  providerEventId: z.string().min(1),
  paymentIntentId: z.string().min(1),
  payload: z.string().optional(),
});

export async function POST(request: Request) {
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
    const outcome = await handlePaymentSucceededWebhook(db, parsed.data);
    return NextResponse.json(outcome);
  } catch (error) {
    if (error instanceof AppError) {
      return NextResponse.json({ error: error.message, code: error.code }, { status: 400 });
    }
    throw error;
  }
}
