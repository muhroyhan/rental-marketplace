"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import { db } from "@/db/client";
import { requireRole } from "@/lib/session";
import { toActionResult, type ActionResult } from "@/lib/action-result";
import { ConflictError, ValidationError } from "@/lib/errors";
import { failWithdrawal, markWithdrawalPaid } from "@/modules/withdrawal/service";

const markPaidSchema = z.object({ withdrawalRequestId: z.string().min(1) });
export type MarkWithdrawalPaidInput = z.infer<typeof markPaidSchema>;

/**
 * The manual confirmation: a human made this transfer by hand and is recording it.
 *
 * `actor` carries the admin's id through to `withdrawal_history.actor_id` and an
 * `audit_log` row (review Q2.3) — before this, the most sensitive button in the ops surface
 * was indistinguishable from the cron doing the same thing.
 *
 * A `false` return means the guarded UPDATE matched nothing: the request had already left
 * `pending`/`processing`, so somebody (or the reconcile job) got there first. That is a
 * conflict to report, not a silent success — the admin must not be told money moved when it
 * did not.
 */
export async function markWithdrawalPaidAction(
  input: MarkWithdrawalPaidInput,
): Promise<ActionResult<void>> {
  return toActionResult(async () => {
    const session = await requireRole("admin");
    const parsed = markPaidSchema.safeParse(input);
    if (!parsed.success) throw new ValidationError(parsed.error.issues[0]?.message ?? "Input tidak valid");

    const moved = await markWithdrawalPaid(db, {
      withdrawalRequestId: parsed.data.withdrawalRequestId,
      actor: { kind: "admin", adminId: session.user.id },
    });
    if (!moved) {
      throw new ConflictError("Penarikan ini sudah tidak dalam status pending/processing — muat ulang halaman");
    }

    revalidatePath("/admin/withdrawals");
    revalidatePath("/admin/dashboard");
    revalidatePath("/admin/audit-log");
  });
}

const failSchema = z.object({
  withdrawalRequestId: z.string().min(1),
  reason: z.string().trim().min(1, "Alasan wajib diisi"),
});
export type FailWithdrawalInput = z.infer<typeof failSchema>;

/** Confirmed NOT out — the reservation goes back to the withdrawable account. */
export async function failWithdrawalAction(
  input: FailWithdrawalInput,
): Promise<ActionResult<void>> {
  return toActionResult(async () => {
    const session = await requireRole("admin");
    const parsed = failSchema.safeParse(input);
    if (!parsed.success) throw new ValidationError(parsed.error.issues[0]?.message ?? "Input tidak valid");

    const moved = await failWithdrawal(db, {
      withdrawalRequestId: parsed.data.withdrawalRequestId,
      reason: parsed.data.reason,
      actor: { kind: "admin", adminId: session.user.id },
    });
    if (!moved) {
      throw new ConflictError("Penarikan ini sudah tidak dalam status pending/processing — muat ulang halaman");
    }

    revalidatePath("/admin/withdrawals");
    revalidatePath("/admin/dashboard");
    revalidatePath("/admin/audit-log");
  });
}
