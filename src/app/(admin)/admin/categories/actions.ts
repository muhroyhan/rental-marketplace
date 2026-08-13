"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import { db } from "@/db/client";
import { requireRole } from "@/lib/session";
import { toActionResult, type ActionResult } from "@/lib/action-result";
import { ValidationError } from "@/lib/errors";
import { createCategory, deleteCategory, createSubcategory, deleteSubcategory, updateCategory, updateSubcategory } from "@/modules/catalog/service";

/** No random suffix, unlike vendor item slugs — these are stable cross-vendor URLs (`/categories/[slug]`). */
function slugify(name: string): string {
  return name
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/(^-|-$)/g, "");
}

const createCategorySchema = z.object({ name: z.string().min(1, "Nama wajib diisi") });
export type CreateCategoryInput = z.infer<typeof createCategorySchema>;

export async function createCategoryAction(input: CreateCategoryInput): Promise<ActionResult<{ categoryId: string }>> {
  return toActionResult(async () => {
    await requireRole("admin");
    const parsed = createCategorySchema.safeParse(input);
    if (!parsed.success) throw new ValidationError(parsed.error.issues[0]?.message ?? "Input tidak valid");

    const created = await createCategory(db, { name: parsed.data.name, slug: slugify(parsed.data.name) });
    revalidatePath("/admin/categories");
    return { categoryId: created.id };
  });
}

export async function deleteCategoryAction(categoryId: string): Promise<ActionResult<void>> {
  return toActionResult(async () => {
    await requireRole("admin");
    if (!categoryId) throw new ValidationError("categoryId wajib diisi");

    await deleteCategory(db, categoryId);
    revalidatePath("/admin/categories");
  });
}

const updateCategorySchema = z.object({ categoryId: z.string().min(1), name: z.string().min(1, "Nama wajib diisi") });
export async function updateCategoryAction(input: z.infer<typeof updateCategorySchema>): Promise<ActionResult<void>> {
  return toActionResult(async () => {
    await requireRole("admin");
    const parsed = updateCategorySchema.safeParse(input);
    if (!parsed.success) throw new ValidationError(parsed.error.issues[0]?.message ?? "Input tidak valid");
    await updateCategory(db, parsed.data.categoryId, { name: parsed.data.name, slug: slugify(parsed.data.name) });
    revalidatePath("/admin/categories");
  });
}

const createSubcategorySchema = z.object({
  categoryId: z.string().min(1, "Kategori wajib dipilih"),
  name: z.string().min(1, "Nama wajib diisi"),
});
export type CreateSubcategoryInput = z.infer<typeof createSubcategorySchema>;

export async function createSubcategoryAction(
  input: CreateSubcategoryInput,
): Promise<ActionResult<{ subcategoryId: string }>> {
  return toActionResult(async () => {
    await requireRole("admin");
    const parsed = createSubcategorySchema.safeParse(input);
    if (!parsed.success) throw new ValidationError(parsed.error.issues[0]?.message ?? "Input tidak valid");

    const created = await createSubcategory(db, {
      categoryId: parsed.data.categoryId,
      name: parsed.data.name,
      slug: slugify(parsed.data.name),
    });
    revalidatePath("/admin/categories");
    return { subcategoryId: created.id };
  });
}

export async function deleteSubcategoryAction(subcategoryId: string): Promise<ActionResult<void>> {
  return toActionResult(async () => {
    await requireRole("admin");
    if (!subcategoryId) throw new ValidationError("subcategoryId wajib diisi");

    await deleteSubcategory(db, subcategoryId);
    revalidatePath("/admin/categories");
  });
}

const updateSubcategorySchema = z.object({ subcategoryId: z.string().min(1), name: z.string().min(1, "Nama wajib diisi") });
export async function updateSubcategoryAction(input: z.infer<typeof updateSubcategorySchema>): Promise<ActionResult<void>> {
  return toActionResult(async () => {
    await requireRole("admin");
    const parsed = updateSubcategorySchema.safeParse(input);
    if (!parsed.success) throw new ValidationError(parsed.error.issues[0]?.message ?? "Input tidak valid");
    await updateSubcategory(db, parsed.data.subcategoryId, { name: parsed.data.name, slug: slugify(parsed.data.name) });
    revalidatePath("/admin/categories");
  });
}
