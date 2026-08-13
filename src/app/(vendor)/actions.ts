"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import { db } from "@/db/client";
import { requireSession, requireStoreOwnership } from "@/lib/session";
import { toActionResult, type ActionResult } from "@/lib/action-result";
import { NotFoundError, UnauthorizedError, ValidationError } from "@/lib/errors";
import * as catalogService from "@/modules/catalog/service";
import * as catalogQueries from "@/modules/catalog/queries";
import { blockSlot } from "@/modules/availability/service";

/** A plausible-unique slug from a name — `createStore`/`createItem` do not generate one themselves. */
function slugify(name: string): string {
  const base = name
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/(^-|-$)/g, "");
  return `${base}-${Math.random().toString(36).slice(2, 8)}`;
}

/** A non-negative integer amount typed as a string — bigint does not cross the Server Action boundary reliably. */
const moneyString = z.string().regex(/^\d+$/, "Harus berupa angka bulat non-negatif");

async function assertOwnsStore(storeId: string, vendorUserId: string): Promise<void> {
  const ownerId = await catalogQueries.getStoreOwner(db, storeId);
  if (!ownerId) throw new NotFoundError("store", storeId);
  if (ownerId !== vendorUserId) throw new UnauthorizedError("Toko ini bukan milik Anda");
}

/**
 * Kept as the OUTER of two checks. Since review R2.1 the catalog service asserts ownership
 * itself, so this is no longer load-bearing — it fails a little earlier with a message aimed
 * at this UI, exactly as `requireRole("admin")` sits in front of `assertIsAdmin` on the
 * dispute path. Returns the item's `storeId` so callers that also need it (none currently do)
 * don't have to look it up twice.
 */
async function assertOwnsItem(itemId: string, vendorUserId: string): Promise<string> {
  const owner = await catalogQueries.getItemOwner(db, itemId);
  if (!owner) throw new NotFoundError("item", itemId);
  if (owner.ownerId !== vendorUserId) throw new UnauthorizedError("Item ini bukan milik Anda");
  return owner.storeId;
}

/**
 * `.strict()` for review R2.6: `ownerId` comes from the session and must never be accepted
 * from the payload. Zod's default is to strip unknown keys silently, which is safe but
 * indistinguishable from "the field was honoured" when reading a log. Rejecting outright makes
 * an attempt visible — and matters more once untrusted JSON, not just this form, reaches here.
 */
const createStoreSchema = z
  .object({
    name: z.string().min(1, "Nama toko wajib diisi"),
    city: z.string().min(1, "Kota wajib diisi"),
    province: z.string().min(1, "Provinsi wajib diisi"),
    /** Fase 14 pinpoint — optional at creation; can be set later from the dashboard. */
    latitude: z.number().min(-90).max(90).optional(),
    longitude: z.number().min(-180).max(180).optional(),
  })
  .strict();
export type CreateStoreInput = z.infer<typeof createStoreSchema>;

export async function createStoreAction(input: CreateStoreInput): Promise<ActionResult<{ storeId: string }>> {
  return toActionResult(async () => {
    // Not `requireStoreOwnership()` — this is the action that creates the FIRST store, so
    // any signed-in user must reach it. `catalogService.createStore` enforces the real gate
    // (`isFullyVerified`).
    const session = await requireSession();
    const parsed = createStoreSchema.safeParse(input);
    if (!parsed.success) throw new ValidationError(parsed.error.issues[0]?.message ?? "Input tidak valid");

    const created = await catalogService.createStore(db, {
      ownerId: session.user.id, // never taken from the client
      name: parsed.data.name,
      slug: slugify(parsed.data.name),
      city: parsed.data.city,
      province: parsed.data.province,
      latitude: parsed.data.latitude,
      longitude: parsed.data.longitude,
    });

    revalidatePath("/vendor/dashboard");
    return { storeId: created.id };
  });
}

const updateStoreLocationSchema = z.object({
  storeId: z.string().min(1),
  latitude: z.number().min(-90).max(90),
  longitude: z.number().min(-180).max(180),
});
export type UpdateStoreLocationInput = z.infer<typeof updateStoreLocationSchema>;

export async function updateStoreLocationAction(
  input: UpdateStoreLocationInput,
): Promise<ActionResult<void>> {
  return toActionResult(async () => {
    const session = await requireStoreOwnership();
    const parsed = updateStoreLocationSchema.safeParse(input);
    if (!parsed.success) throw new ValidationError(parsed.error.issues[0]?.message ?? "Input tidak valid");
    await assertOwnsStore(parsed.data.storeId, session.user.id);

    await catalogService.updateStoreLocation(db, parsed.data.storeId, {
      latitude: parsed.data.latitude,
      longitude: parsed.data.longitude,
      vendorUserId: session.user.id,
    });
    revalidatePath("/vendor/dashboard");
  });
}

const createItemSchema = z.object({
  storeId: z.string().min(1),
  subcategoryId: z.string().min(1, "Kategori wajib dipilih"),
  unitId: z.string().min(1, "Satuan wajib dipilih"),
  cancellationPolicyId: z.string().min(1, "Kebijakan pembatalan wajib dipilih"),
  name: z.string().min(1, "Nama item wajib diisi"),
  description: z.string().optional(),
  quantity: z.number().int().positive("Jumlah harus lebih dari 0"),
  deposit: moneyString,
  replacementValue: moneyString,
  operatorIncluded: z.boolean().optional(),
  weightKg: z.number().positive("Berat harus lebih dari 0"),
  volumeM3: z.number().positive("Volume harus lebih dari 0"),
  bookingType: z.enum(["instant", "standard", "delay"]).optional(),
});
export type CreateItemInput = z.infer<typeof createItemSchema>;

export async function createItemAction(input: CreateItemInput): Promise<ActionResult<{ itemId: string }>> {
  return toActionResult(async () => {
    const session = await requireStoreOwnership();
    const parsed = createItemSchema.safeParse(input);
    if (!parsed.success) throw new ValidationError(parsed.error.issues[0]?.message ?? "Input tidak valid");
    await assertOwnsStore(parsed.data.storeId, session.user.id);

    const created = await catalogService.createItem(db, {
      vendorUserId: session.user.id,
      storeId: parsed.data.storeId,
      subcategoryId: parsed.data.subcategoryId,
      unitId: parsed.data.unitId,
      cancellationPolicyId: parsed.data.cancellationPolicyId,
      name: parsed.data.name,
      slug: slugify(parsed.data.name),
      description: parsed.data.description,
      quantity: parsed.data.quantity,
      deposit: BigInt(parsed.data.deposit),
      replacementValue: BigInt(parsed.data.replacementValue),
      operatorIncluded: parsed.data.operatorIncluded,
      weightKg: parsed.data.weightKg,
      volumeM3: parsed.data.volumeM3,
      bookingType: parsed.data.bookingType,
    });

    revalidatePath("/vendor/items");
    return { itemId: created.id };
  });
}

const addItemImageSchema = z.object({
  itemId: z.string().min(1),
  url: z.string().url("URL tidak valid"),
});
export type AddItemImageInput = z.infer<typeof addItemImageSchema>;

export async function addItemImageAction(input: AddItemImageInput): Promise<ActionResult<void>> {
  return toActionResult(async () => {
    const session = await requireStoreOwnership();
    const parsed = addItemImageSchema.safeParse(input);
    if (!parsed.success) throw new ValidationError(parsed.error.issues[0]?.message ?? "Input tidak valid");
    await assertOwnsItem(parsed.data.itemId, session.user.id);

    await catalogService.addItemImage(db, {
      itemId: parsed.data.itemId,
      url: parsed.data.url,
      vendorUserId: session.user.id,
    });
    revalidatePath(`/vendor/items/${parsed.data.itemId}/edit`);
  });
}

const addRentalPriceTierSchema = z.object({
  itemId: z.string().min(1),
  minDurationHours: z.number().int().positive(),
  maxDurationHours: z.number().int().positive().optional(),
  pricePerUnit: moneyString,
});
export type AddRentalPriceTierInput = z.infer<typeof addRentalPriceTierSchema>;

export async function addRentalPriceTierAction(input: AddRentalPriceTierInput): Promise<ActionResult<void>> {
  return toActionResult(async () => {
    const session = await requireStoreOwnership();
    const parsed = addRentalPriceTierSchema.safeParse(input);
    if (!parsed.success) throw new ValidationError(parsed.error.issues[0]?.message ?? "Input tidak valid");
    await assertOwnsItem(parsed.data.itemId, session.user.id);

    await catalogService.addRentalPriceTier(db, parsed.data.itemId, {
      vendorUserId: session.user.id,
      minDurationHours: parsed.data.minDurationHours,
      maxDurationHours: parsed.data.maxDurationHours,
      pricePerUnit: BigInt(parsed.data.pricePerUnit),
    });
    revalidatePath(`/vendor/items/${parsed.data.itemId}/edit`);
  });
}

/** `canPublishItem`'s `reasons[]` reach the client verbatim via `AppError.message` — `publishItem` joins them into one `ConflictError`, not returned structurally. */
export async function publishItemAction(itemId: string): Promise<ActionResult<void>> {
  return toActionResult(async () => {
    const session = await requireStoreOwnership();
    if (!itemId) throw new ValidationError("itemId wajib diisi");
    await assertOwnsItem(itemId, session.user.id);

    await catalogService.publishItem(db, itemId, session.user.id);
    revalidatePath("/vendor/items");
    revalidatePath(`/vendor/items/${itemId}/edit`);
  });
}

const blockSlotSchema = z.object({
  itemId: z.string().min(1),
  slotIndex: z.number().int().min(0),
  start: z.string().datetime(),
  end: z.string().datetime(),
});
export type BlockSlotInput = z.infer<typeof blockSlotSchema>;

/** Blocks one inventory slot; `blockSlot` is the retry-owning public availability wrapper. */
export async function blockSlotAction(input: BlockSlotInput): Promise<ActionResult<void>> {
  return toActionResult(async () => {
    const session = await requireStoreOwnership();
    const parsed = blockSlotSchema.safeParse(input);
    if (!parsed.success) throw new ValidationError(parsed.error.issues[0]?.message ?? "Input tidak valid");
    await assertOwnsItem(parsed.data.itemId, session.user.id);
    await blockSlot(db, {
      itemId: parsed.data.itemId,
      slotIndex: parsed.data.slotIndex,
      period: { start: new Date(parsed.data.start), end: new Date(parsed.data.end) },
    });
    revalidatePath(`/vendor/items/${parsed.data.itemId}/edit`);
  });
}
