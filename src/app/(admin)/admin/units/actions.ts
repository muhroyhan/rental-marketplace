"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import { db } from "@/db/client";
import { requireRole } from "@/lib/session";
import { toActionResult, type ActionResult } from "@/lib/action-result";
import { ValidationError } from "@/lib/errors";
import { createUnit, deleteUnit, updateUnit } from "@/modules/catalog/service";

const createUnitSchema = z.object({ name: z.string().min(1, "Nama wajib diisi") });
export type CreateUnitInput = z.infer<typeof createUnitSchema>;

export async function createUnitAction(input: CreateUnitInput): Promise<ActionResult<{ unitId: string }>> {
  return toActionResult(async () => {
    await requireRole("admin");
    const parsed = createUnitSchema.safeParse(input);
    if (!parsed.success) throw new ValidationError(parsed.error.issues[0]?.message ?? "Input tidak valid");

    const created = await createUnit(db, parsed.data);
    revalidatePath("/admin/units");
    return { unitId: created.id };
  });
}

export async function deleteUnitAction(unitId: string): Promise<ActionResult<void>> {
  return toActionResult(async () => {
    await requireRole("admin");
    if (!unitId) throw new ValidationError("unitId wajib diisi");

    await deleteUnit(db, unitId);
    revalidatePath("/admin/units");
  });
}

const updateUnitSchema = z.object({ unitId: z.string().min(1), name: z.string().min(1, "Nama wajib diisi") });
export async function updateUnitAction(input: z.infer<typeof updateUnitSchema>): Promise<ActionResult<void>> {
  return toActionResult(async () => {
    await requireRole("admin");
    const parsed = updateUnitSchema.safeParse(input);
    if (!parsed.success) throw new ValidationError(parsed.error.issues[0]?.message ?? "Input tidak valid");
    await updateUnit(db, parsed.data.unitId, { name: parsed.data.name });
    revalidatePath("/admin/units");
  });
}
