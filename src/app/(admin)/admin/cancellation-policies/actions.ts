"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import { db } from "@/db/client";
import { requireRole } from "@/lib/session";
import { toActionResult, type ActionResult } from "@/lib/action-result";
import { ValidationError } from "@/lib/errors";
import {
  createCancellationPolicy,
  deleteCancellationPolicy,
  createCancellationPolicyTier,
  updateCancellationPolicy,
  updateCancellationPolicyTier,
  deleteCancellationPolicyTier,
} from "@/modules/catalog/service";

const POLICY_TYPES = ["no_cancellation", "immediate_14_days", "immediate_7_days", "last_minute"] as const;

const createPolicySchema = z.object({
  name: z.string().min(1, "Nama wajib diisi"),
  type: z.enum(POLICY_TYPES),
});
export type CreateCancellationPolicyInput = z.infer<typeof createPolicySchema>;

export async function createCancellationPolicyAction(
  input: CreateCancellationPolicyInput,
): Promise<ActionResult<{ policyId: string }>> {
  return toActionResult(async () => {
    await requireRole("admin");
    const parsed = createPolicySchema.safeParse(input);
    if (!parsed.success) throw new ValidationError(parsed.error.issues[0]?.message ?? "Input tidak valid");

    const created = await createCancellationPolicy(db, parsed.data);
    revalidatePath("/admin/cancellation-policies");
    return { policyId: created.id };
  });
}

export async function deleteCancellationPolicyAction(policyId: string): Promise<ActionResult<void>> {
  return toActionResult(async () => {
    await requireRole("admin");
    if (!policyId) throw new ValidationError("policyId wajib diisi");

    await deleteCancellationPolicy(db, policyId);
    revalidatePath("/admin/cancellation-policies");
  });
}

const updatePolicySchema = z.object({ policyId: z.string().min(1), name: z.string().min(1, "Nama wajib diisi"), type: z.enum(POLICY_TYPES) });
export async function updateCancellationPolicyAction(input: z.infer<typeof updatePolicySchema>): Promise<ActionResult<void>> {
  return toActionResult(async () => {
    await requireRole("admin");
    const parsed = updatePolicySchema.safeParse(input);
    if (!parsed.success) throw new ValidationError(parsed.error.issues[0]?.message ?? "Input tidak valid");
    await updateCancellationPolicy(db, parsed.data.policyId, { name: parsed.data.name, type: parsed.data.type });
    revalidatePath("/admin/cancellation-policies");
  });
}

const createTierSchema = z.object({
  policyId: z.string().min(1, "Kebijakan wajib dipilih"),
  minHoursBeforeStart: z.number().int().min(0, "Tidak boleh negatif"),
  refundPercent: z.number().int().min(0).max(100, "0-100"),
});
export type CreateCancellationPolicyTierInput = z.infer<typeof createTierSchema>;

/** §7.1's matrix, one boundary at a time — `minHoursBeforeStart` ties directly to `refundPercentFor`'s tier lookup. */
export async function createCancellationPolicyTierAction(
  input: CreateCancellationPolicyTierInput,
): Promise<ActionResult<{ tierId: string }>> {
  return toActionResult(async () => {
    await requireRole("admin");
    const parsed = createTierSchema.safeParse(input);
    if (!parsed.success) throw new ValidationError(parsed.error.issues[0]?.message ?? "Input tidak valid");

    const created = await createCancellationPolicyTier(db, parsed.data);
    revalidatePath("/admin/cancellation-policies");
    return { tierId: created.id };
  });
}

const updateTierSchema = z.object({
  tierId: z.string().min(1),
  refundPercent: z.number().int().min(0).max(100, "0-100"),
});
export type UpdateCancellationPolicyTierInput = z.infer<typeof updateTierSchema>;

export async function updateCancellationPolicyTierAction(
  input: UpdateCancellationPolicyTierInput,
): Promise<ActionResult<void>> {
  return toActionResult(async () => {
    await requireRole("admin");
    const parsed = updateTierSchema.safeParse(input);
    if (!parsed.success) throw new ValidationError(parsed.error.issues[0]?.message ?? "Input tidak valid");

    await updateCancellationPolicyTier(db, parsed.data.tierId, { refundPercent: parsed.data.refundPercent });
    revalidatePath("/admin/cancellation-policies");
  });
}

export async function deleteCancellationPolicyTierAction(tierId: string): Promise<ActionResult<void>> {
  return toActionResult(async () => {
    await requireRole("admin");
    if (!tierId) throw new ValidationError("tierId wajib diisi");

    await deleteCancellationPolicyTier(db, tierId);
    revalidatePath("/admin/cancellation-policies");
  });
}
