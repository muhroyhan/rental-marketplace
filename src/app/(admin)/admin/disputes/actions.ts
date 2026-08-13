"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import { db } from "@/db/client";
import { requireRole } from "@/lib/session";
import { toActionResult, type ActionResult } from "@/lib/action-result";
import { ValidationError } from "@/lib/errors";
import { previewDepositSplit, resolveDispute } from "@/modules/dispute/service";

/**
 * Amounts arrive as strings, not numbers — `Rupiah` is a `bigint` and JSON has no such type,
 * so a number would silently lose precision above 2^53 on the way through a Server Action's
 * serialization boundary. Same convention the promo and checkout actions use.
 */
const amountSchema = z
  .string()
  .trim()
  .regex(/^\d*$/, "Nominal harus berupa angka bulat non-negatif")
  .transform((value) => (value === "" ? 0n : BigInt(value)));

const previewSchema = z.object({
  disputeId: z.string().min(1),
  awardToVendor: amountSchema,
  awardToRenter: amountSchema,
});
export type PreviewSplitInput = z.input<typeof previewSchema>;

export type PreviewSplitResult = {
  depositHeld: string;
  vendorReleasable: string;
  depositToVendor: string;
  depositToRenter: string;
  vendorDeduction: string;
  unrecoveredVendorClaim: string;
  unrecoveredRenterClaim: string;
  vendorReleasedNet: string;
};

/**
 * Review Q1.3 — the dry run behind the form's preview.
 *
 * `computeDepositSplit` caps each award at its funding source and records the shortfall as
 * `unrecovered*`. Structurally right, and invisible: a 1,000,000,000 award committed silently
 * as a 500,000 payout. This runs the identical maths against the identical live inputs, so the
 * admin sees the real outcome before deciding. It writes nothing.
 */
export async function previewDisputeSplitAction(
  input: PreviewSplitInput,
): Promise<ActionResult<PreviewSplitResult>> {
  return toActionResult(async () => {
    await requireRole("admin");
    const parsed = previewSchema.safeParse(input);
    if (!parsed.success) throw new ValidationError(parsed.error.issues[0]?.message ?? "Input tidak valid");

    const preview = await previewDepositSplit(db, {
      disputeId: parsed.data.disputeId,
      awardToVendor: parsed.data.awardToVendor,
      awardToRenter: parsed.data.awardToRenter,
    });

    // bigint does not survive the Server Action boundary either — stringify on the way out.
    return {
      depositHeld: String(preview.depositHeld),
      vendorReleasable: String(preview.vendorReleasable),
      depositToVendor: String(preview.depositToVendor),
      depositToRenter: String(preview.depositToRenter),
      vendorDeduction: String(preview.vendorDeduction),
      unrecoveredVendorClaim: String(preview.unrecoveredVendorClaim),
      unrecoveredRenterClaim: String(preview.unrecoveredRenterClaim),
      vendorReleasedNet: String(preview.vendorReleasedNet),
    };
  });
}

const resolveSchema = z.object({
  disputeId: z.string().min(1),
  awardToVendor: amountSchema,
  awardToRenter: amountSchema,
  note: z.string().trim().optional(),
});
export type ResolveDisputeActionInput = z.input<typeof resolveSchema>;

/**
 * Calls `resolveDispute`, the WRAPPER — never `doResolveDispute`.
 *
 * Only the wrapper runs `withSerializableRetry` and maps a `UNIQUE_VIOLATION` on the
 * `dispute_resolution:<id>` idempotency key to a `ConflictError`. Reaching past it into the
 * `do*` half would give a double-submit a second path to money that the first one's guards do
 * not cover.
 *
 * `requireRole("admin")` here is the outer of two gates; `doResolveDispute` re-checks the role
 * itself (Q1.1), because a service function that trusts its caller to have checked is one
 * refactor away from not being checked at all.
 */
export async function resolveDisputeAction(
  input: ResolveDisputeActionInput,
): Promise<ActionResult<{ disputeId: string }>> {
  return toActionResult(async () => {
    const session = await requireRole("admin");
    const parsed = resolveSchema.safeParse(input);
    if (!parsed.success) throw new ValidationError(parsed.error.issues[0]?.message ?? "Input tidak valid");

    const result = await resolveDispute(db, {
      disputeId: parsed.data.disputeId,
      adminId: session.user.id,
      awardToVendor: parsed.data.awardToVendor,
      awardToRenter: parsed.data.awardToRenter,
      note: parsed.data.note || undefined,
    });

    revalidatePath("/admin/disputes");
    revalidatePath(`/admin/disputes/${parsed.data.disputeId}`);
    revalidatePath("/admin/deposits");
    revalidatePath("/admin/dashboard");
    revalidatePath("/admin/audit-log");
    return { disputeId: result.disputeId };
  });
}
