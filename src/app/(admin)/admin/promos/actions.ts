"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import { db } from "@/db/client";
import { requireRole } from "@/lib/session";
import { toActionResult, type ActionResult } from "@/lib/action-result";
import { ValidationError } from "@/lib/errors";
import { createPromoCode, updatePromoCode, deactivatePromoCode } from "@/modules/promo/service";

/** A non-negative integer amount typed as a string — bigint does not cross the Server Action boundary reliably (mirrors `(vendor)/actions.ts`'s `moneyString`). */
const moneyString = z.string().regex(/^\d+$/, "Harus berupa angka bulat non-negatif");
const optionalMoneyString = z.union([moneyString, z.literal("")]).optional();

const createPromoSchema = z
  .object({
    code: z.string().min(1, "Kode wajib diisi"),
    type: z.enum(["percent", "fixed"]),
    scope: z.enum(["all", "store", "category", "delivery"]),
    status: z.enum(["scheduled", "active", "expired", "disabled"]).optional(),
    value: moneyString,
    maxDiscount: optionalMoneyString,
    minTransaction: optionalMoneyString,
    quota: z.number().int().positive().optional(),
    perUserLimit: z.number().int().positive().optional(),
    platformBornePercent: z.number().int().min(0).max(100).optional(),
    startsAt: z.string().min(1),
    endsAt: z.string().min(1),
    /** Only meaningful when `scope` is `"store"`/`"category"` — `eligibleBase` reads these via `promo_code_store`/`promo_code_category`. */
    storeIds: z.array(z.string()).optional(),
    categoryIds: z.array(z.string()).optional(),
  })
  .refine((data) => data.scope !== "store" || (data.storeIds && data.storeIds.length > 0), {
    message: "Pilih minimal satu toko untuk scope 'store'",
    path: ["storeIds"],
  })
  .refine((data) => data.scope !== "category" || (data.categoryIds && data.categoryIds.length > 0), {
    message: "Pilih minimal satu kategori untuk scope 'category'",
    path: ["categoryIds"],
  });
export type CreatePromoInput = z.infer<typeof createPromoSchema>;

export async function createPromoCodeAction(input: CreatePromoInput): Promise<ActionResult<{ promoCodeId: string }>> {
  return toActionResult(async () => {
    await requireRole("admin");
    const parsed = createPromoSchema.safeParse(input);
    if (!parsed.success) throw new ValidationError(parsed.error.issues[0]?.message ?? "Input tidak valid");

    const created = await createPromoCode(db, {
      code: parsed.data.code.toUpperCase(),
      type: parsed.data.type,
      scope: parsed.data.scope,
      status: parsed.data.status,
      value: BigInt(parsed.data.value),
      maxDiscount: parsed.data.maxDiscount ? BigInt(parsed.data.maxDiscount) : undefined,
      minTransaction: parsed.data.minTransaction ? BigInt(parsed.data.minTransaction) : undefined,
      quota: parsed.data.quota,
      perUserLimit: parsed.data.perUserLimit,
      platformBornePercent: parsed.data.platformBornePercent,
      startsAt: new Date(parsed.data.startsAt),
      endsAt: new Date(parsed.data.endsAt),
      storeIds: parsed.data.scope === "store" ? parsed.data.storeIds : undefined,
      categoryIds: parsed.data.scope === "category" ? parsed.data.categoryIds : undefined,
    });

    revalidatePath("/admin/promos");
    return { promoCodeId: created.id };
  });
}

const statusSchema = z.object({
  promoCodeId: z.string().min(1),
  status: z.enum(["scheduled", "active", "expired", "disabled"]),
});
export type UpdatePromoStatusInput = z.infer<typeof statusSchema>;

export async function updatePromoStatusAction(input: UpdatePromoStatusInput): Promise<ActionResult<void>> {
  return toActionResult(async () => {
    await requireRole("admin");
    const parsed = statusSchema.safeParse(input);
    if (!parsed.success) throw new ValidationError(parsed.error.issues[0]?.message ?? "Input tidak valid");

    await updatePromoCode(db, parsed.data.promoCodeId, { status: parsed.data.status });
    revalidatePath("/admin/promos");
  });
}

export async function deactivatePromoCodeAction(promoCodeId: string): Promise<ActionResult<void>> {
  return toActionResult(async () => {
    await requireRole("admin");
    if (!promoCodeId) throw new ValidationError("promoCodeId wajib diisi");

    await deactivatePromoCode(db, promoCodeId);
    revalidatePath("/admin/promos");
  });
}
