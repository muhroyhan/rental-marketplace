"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import { db } from "@/db/client";
import { requireSession } from "@/lib/session";
import { toActionResult, type ActionResult } from "@/lib/action-result";
import { ValidationError } from "@/lib/errors";
import { addDisputeMessage, openDispute, withdrawDispute } from "@/modules/dispute/service";

/**
 * Dispute actions shared by the renter order page and the vendor order-line page (audit
 * U1.7). One module, not one per route group, because the service treats both sides
 * identically: `loadLineForParty` resolves the caller's role from the LINE, so there is no
 * renter-specific or vendor-specific rule for these actions to encode. Co-located with
 * `DisputePanel`, the same way `availability-actions.ts` sits beside its picker.
 *
 * Every one of these calls the WRAPPER, never the `do*` half. Only the wrappers run
 * `withSerializableRetry` and map `dispute_one_open_per_line`'s unique violation to a
 * `ConflictError` — which is precisely the double-submit guard, so reaching past them would
 * give a second tab a path around it.
 *
 * The actor is always `session.user.id`. No action takes a user id from its payload, which
 * is why none of these schemas has a field for one.
 */

const amountSchema = z
  .string()
  .trim()
  .regex(/^\d*$/, "Nominal harus berupa angka bulat non-negatif")
  .transform((value) => (value === "" ? 0n : BigInt(value)));

const openSchema = z.object({
  orderLineId: z.string().min(1),
  reason: z.string().trim().min(10, "Jelaskan masalahnya minimal 10 karakter"),
  claimAmount: amountSchema,
});
export type OpenDisputeActionInput = z.input<typeof openSchema>;

/** Paths that show a dispute; revalidated together because one claim appears on several. */
function revalidateDisputeViews(orderId?: string, orderLineId?: string): void {
  if (orderId) revalidatePath(`/orders/${orderId}`);
  if (orderLineId) revalidatePath(`/vendor/orders/${orderLineId}`);
  revalidatePath("/orders");
  revalidatePath("/vendor/orders");
}

export async function openDisputeAction(
  input: OpenDisputeActionInput & { orderId?: string },
): Promise<ActionResult<{ disputeId: string }>> {
  return toActionResult(async () => {
    const session = await requireSession();
    const parsed = openSchema.safeParse(input);
    if (!parsed.success) throw new ValidationError(parsed.error.issues[0]?.message ?? "Input tidak valid");

    const result = await openDispute(db, {
      orderLineId: parsed.data.orderLineId,
      openedByUserId: session.user.id,
      reason: parsed.data.reason,
      claimAmount: parsed.data.claimAmount,
    });

    revalidateDisputeViews(input.orderId, parsed.data.orderLineId);
    return { disputeId: result.disputeId };
  });
}

const messageSchema = z.object({
  disputeId: z.string().min(1),
  body: z.string().trim().min(1, "Pesan tidak boleh kosong"),
});
export type DisputeMessageActionInput = z.input<typeof messageSchema>;

export async function addDisputeMessageAction(
  input: DisputeMessageActionInput & { orderId?: string; orderLineId?: string },
): Promise<ActionResult<{ messageId: string }>> {
  return toActionResult(async () => {
    const session = await requireSession();
    const parsed = messageSchema.safeParse(input);
    if (!parsed.success) throw new ValidationError(parsed.error.issues[0]?.message ?? "Input tidak valid");

    const messageId = await addDisputeMessage(db, {
      disputeId: parsed.data.disputeId,
      senderUserId: session.user.id,
      body: parsed.data.body,
    });

    revalidateDisputeViews(input.orderId, input.orderLineId);
    return { messageId };
  });
}

export async function withdrawDisputeAction(
  input: { disputeId: string; orderId?: string; orderLineId?: string },
): Promise<ActionResult<void>> {
  return toActionResult(async () => {
    const session = await requireSession();
    if (!input.disputeId) throw new ValidationError("disputeId wajib diisi");

    // `withdrawDispute` refuses anyone who is not the OPENER — a stricter test than
    // participation, and deliberately so: the other side answering a claim must not be able
    // to make it disappear. Enforced there, not re-derived here.
    await withdrawDispute(db, { disputeId: input.disputeId, userId: session.user.id });

    revalidateDisputeViews(input.orderId, input.orderLineId);
  });
}
