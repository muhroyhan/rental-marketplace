"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import { db } from "@/db/client";
import { requireSession } from "@/lib/session";
import { toActionResult, type ActionResult } from "@/lib/action-result";
import { ValidationError } from "@/lib/errors";
import { decideReschedule, requestReschedule } from "@/modules/order/reschedule";

/**
 * Reschedule actions (audit U1.6). Fase 9 shipped `requestReschedule`/`decideReschedule`
 * fully reviewed and then never called them from anywhere but a test — the only production
 * reference was `expire-reschedule-requests`, a job expiring requests nobody could create.
 *
 * Both call the WRAPPER. `requestReschedule` is where `withSerializableRetry` lives, where
 * the target hold is taken, and where `reschedule_request_one_active`'s unique violation
 * becomes a `ConflictError` — the double-submit guard. `decideReschedule` guards its own
 * transition with `WHERE state = 'pending'`, so two vendor clicks cannot both decide.
 *
 * Actor from the session in both cases: `renterId` and `vendorUserId` are never payload
 * fields, and the services re-check ownership themselves (`loadLineForRenter`,
 * `assertVendorOwnsRequest`).
 */

const periodSchema = z.object({
  start: z.string().datetime({ offset: true }),
  end: z.string().datetime({ offset: true }),
});

const requestSchema = z.object({
  orderLineId: z.string().min(1),
  kind: z.enum(["reschedule", "extend"]),
  newPeriod: periodSchema,
});
export type RequestRescheduleActionInput = z.input<typeof requestSchema>;

export async function requestRescheduleAction(
  input: RequestRescheduleActionInput & { orderId?: string },
): Promise<ActionResult<{ rescheduleRequestId: string; priceDelta: string }>> {
  return toActionResult(async () => {
    const session = await requireSession();
    const parsed = requestSchema.safeParse(input);
    if (!parsed.success) throw new ValidationError(parsed.error.issues[0]?.message ?? "Input tidak valid");

    const result = await requestReschedule(db, {
      orderLineId: parsed.data.orderLineId,
      renterId: session.user.id,
      kind: parsed.data.kind,
      newPeriod: {
        start: new Date(parsed.data.newPeriod.start),
        end: new Date(parsed.data.newPeriod.end),
      },
    });

    if (input.orderId) revalidatePath(`/orders/${input.orderId}`);
    revalidatePath("/orders");
    return {
      rescheduleRequestId: result.rescheduleRequestId,
      // bigint does not survive the Server Action boundary — stringify on the way out, the
      // same convention the checkout and dispute-resolution actions use.
      priceDelta: String(result.priceDelta),
    };
  });
}

const decideSchema = z.object({
  rescheduleRequestId: z.string().min(1),
  approve: z.boolean(),
});
export type DecideRescheduleActionInput = z.input<typeof decideSchema>;

export async function decideRescheduleAction(
  input: DecideRescheduleActionInput & { orderLineId?: string },
): Promise<ActionResult<{ status: string; amount: string | null }>> {
  return toActionResult(async () => {
    const session = await requireSession();
    const parsed = decideSchema.safeParse(input);
    if (!parsed.success) throw new ValidationError(parsed.error.issues[0]?.message ?? "Input tidak valid");

    const result = await decideReschedule(db, {
      rescheduleRequestId: parsed.data.rescheduleRequestId,
      vendorUserId: session.user.id,
      approve: parsed.data.approve,
    });

    if (input.orderLineId) revalidatePath(`/vendor/orders/${input.orderLineId}`);
    revalidatePath("/vendor/orders");
    revalidatePath("/orders");

    return {
      status: result.status,
      amount:
        result.status === "awaiting_payment"
          ? String(result.amount)
          : result.status === "applied"
            ? String(result.credited)
            : null,
    };
  });
}
