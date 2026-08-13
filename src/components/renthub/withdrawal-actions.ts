"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import { db } from "@/db/client";
import { requireSession } from "@/lib/session";
import { toActionResult, type ActionResult } from "@/lib/action-result";
import { ValidationError } from "@/lib/errors";
import { requestWithdrawal } from "@/modules/withdrawal/service";

/**
 * Withdrawal request, shared by `/account/withdrawals` and `/vendor/withdrawals`
 * (audit U1.8/U1.16). One module for the same reason the dispute actions are one: the scope
 * is a parameter of the same service call, not a different rule.
 *
 * Calls `requestWithdrawal`, the WRAPPER — never `doRequestWithdrawal`. The wrapper is what
 * runs `withSerializableRetry` and what turns `withdrawal_one_in_flight`'s unique violation
 * into a `ConflictError`; that index IS the double-submit guard (decision record 0005 §B),
 * and money leaving the system is the worst place to route around one.
 *
 * `userId` is always the session's. `scopeId` is NOT trusted: `assertMayWithdraw` inside the
 * service checks that a `vendor` scope names a store this user owns and a `renter` scope
 * names the user themselves, and applies the outstanding-debt gate. Re-deriving that here
 * would be a second copy to keep in agreement — the same reasoning `/api/v1/withdrawals`
 * already records.
 */

const requestSchema = z.object({
  scope: z.enum(["renter", "vendor"]),
  /** `user.id` for a renter withdrawal, `store.id` for a vendor one. Verified by the service. */
  scopeId: z.string().min(1),
  /** String, not number: `Rupiah` is a bigint and JSON has no such type. */
  amount: z
    .string()
    .trim()
    .regex(/^\d+$/, "Nominal harus berupa angka bulat")
    .transform((value) => BigInt(value)),
  bankInfoId: z.string().min(1, "Pilih rekening tujuan"),
});
export type RequestWithdrawalActionInput = z.input<typeof requestSchema>;

export async function requestWithdrawalAction(
  input: RequestWithdrawalActionInput,
): Promise<ActionResult<{ withdrawalRequestId: string; amount: string }>> {
  return toActionResult(async () => {
    const session = await requireSession();
    const parsed = requestSchema.safeParse(input);
    if (!parsed.success) throw new ValidationError(parsed.error.issues[0]?.message ?? "Input tidak valid");

    const result = await requestWithdrawal(db, {
      scope: parsed.data.scope,
      scopeId: parsed.data.scopeId,
      userId: session.user.id,
      amount: parsed.data.amount,
      bankInfoId: parsed.data.bankInfoId,
    });

    revalidatePath(parsed.data.scope === "vendor" ? "/vendor/withdrawals" : "/account/withdrawals");
    revalidatePath(parsed.data.scope === "vendor" ? "/vendor/dashboard" : "/account");

    return {
      withdrawalRequestId: result.withdrawalRequestId,
      amount: String(result.amount),
    };
  });
}
