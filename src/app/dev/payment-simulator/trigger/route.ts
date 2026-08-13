import { NextResponse } from "next/server";
import { z } from "zod";
import { db } from "@/db/client";
import { AppError } from "@/lib/errors";
import {
  assertPaymentSimulatorEnabled,
  simulatePaymentSucceeded,
} from "@/modules/payment/simulator";

/**
 * Dev-only payment success trigger, mirroring `/dev/simulator`'s shape exactly (including its
 * 403-on-production guard).
 *
 * It calls `simulatePaymentSucceeded`, which routes through the same
 * `handlePaymentSucceededWebhook` that `/api/webhooks/payment` uses — the same choice
 * `modules/delivery/simulator` documents ("both paths converge on the same write"). Issuing a
 * self-HTTP POST to the webhook route instead would add an origin dependency and a network
 * failure mode without exercising a single extra line of the capture path.
 *
 * Lives at `/dev/payment-simulator/trigger`, one segment below the page: Next.js forbids a
 * `route.ts` and a `page.tsx` on the SAME segment, so the form and its endpoint cannot share
 * `/dev/payment-simulator`.
 */
const bodySchema = z.object({ paymentIntentId: z.string().min(1) });

export async function POST(request: Request) {
  try {
    assertPaymentSimulatorEnabled();
  } catch (error) {
    if (error instanceof AppError) {
      return NextResponse.json({ error: error.message }, { status: 403 });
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
    const outcome = await simulatePaymentSucceeded(db, parsed.data);
    return NextResponse.json(outcome);
  } catch (error) {
    if (error instanceof AppError) {
      return NextResponse.json({ error: error.message, code: error.code }, { status: 400 });
    }
    throw error;
  }
}
