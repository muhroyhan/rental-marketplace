import { and, asc, eq, sql } from "drizzle-orm";
import type { Database, Executor } from "@/db/executor";
import { splitRupiah } from "@/lib/money";
import { cart, cartLine, deliveryGroup } from "@/db/schema/cart";
import { item, itemRentalPrice, subcategory } from "@/db/schema/catalog";
import { ConflictError, NotFoundError, UnauthorizedError } from "@/lib/errors";
import { getAvailableQty } from "@/modules/availability/service";
import { fromRangeLiteral, toRangeLiteral, type Period } from "@/modules/availability/period";
import { computeLinePricing, type RentalPriceTier } from "@/modules/pricing/policy";
import { selectFleet, findFleet, fitsFleet } from "@/modules/delivery/policy";
import {
  canCombineDelivery,
  canJoinGroup,
  type CombineCandidateLine,
} from "./policy";
import { applyPromo, type PromoApplication, type PromoCartLine } from "@/modules/promo/policy";
import { loadPromoDefinition, countConsumingUsages, countUserConsumingUsages } from "@/modules/promo/service";

/**
 * Review R2.2 — the cart mutations check ownership HERE, not only in the Server Action.
 *
 * `removeCartLine` and `updateCartLineQty` previously took no user identity at all, so they
 * could not have checked even if they wanted to; `addCartLine` trusted a `cartId` handed to
 * it. The action's `assertOwnsCartLine` was the only thing between one renter and another's
 * cart — the same shape as `doResolveDispute` before Q1.1, and the same fix.
 *
 * Same wording and structure as `catalog.service.assertVendorOwnsStore` and
 * `order.service.assertVendorOwnsOrderLine`, so all three read as one rule.
 */
async function assertOwnsCart(executor: Executor, cartId: string, userId: string): Promise<void> {
  const [row] = await executor.select({ renterId: cart.renterId, status: cart.status }).from(cart).where(eq(cart.id, cartId));
  if (!row) throw new NotFoundError("cart", cartId);
  if (row.renterId !== userId) throw new UnauthorizedError("Cart ini bukan milik pengguna tersebut");
  /**
   * `checkout` (order/service.ts) marks the cart `converted` but never deletes its lines, so
   * a `cartId`/`cartLineId` handed to any of these mutations stays a valid FK reference even
   * after the cart it points at has already been checked out — nothing previously stopped a
   * mutation from landing on it. Harmless for a single real renter (the client always
   * re-resolves via `getOrCreateCartForUser`, which only returns an active cart, so this path
   * needs an already-stale id), but a request that was merely IN FLIGHT when checkout
   * committed elsewhere would silently mutate a cart no one will ever see again — e.g. adding
   * a line that consumes real stock for an order that already closed without it.
   */
  if (row.status !== "active") {
    throw new ConflictError("Keranjang ini sudah tidak aktif — muat ulang halaman");
  }
}

type CartLineRow = typeof cartLine.$inferSelect;

async function assertOwnsCartLine(
  executor: Executor,
  cartLineId: string,
  userId: string,
): Promise<CartLineRow> {
  const [line] = await executor.select().from(cartLine).where(eq(cartLine.id, cartLineId));
  if (!line) throw new NotFoundError("cartLine", cartLineId);
  await assertOwnsCart(executor, line.cartId, userId);
  return line;
}

export async function createCart(db: Database, renterId: string): Promise<string> {
  const [row] = await db.insert(cart).values({ renterId }).returning({ id: cart.id });
  return row.id;
}

type ItemPricingContext = {
  storeId: string;
  categoryId: string;
  weightKg: number;
  volumeM3: number;
  deposit: bigint;
  operatorIncluded: boolean;
  cancellationPolicyId: string;
  bookingType: "instant" | "standard" | "delay";
  tiers: RentalPriceTier[];
};

export async function loadItemPricingContext(
  executor: Executor,
  itemId: string,
): Promise<ItemPricingContext> {
  const [row] = await executor
    .select({
      storeId: item.storeId,
      categoryId: subcategory.categoryId,
      weightKg: item.weightKg,
      volumeM3: item.volumeM3,
      deposit: item.deposit,
      operatorIncluded: item.operatorIncluded,
      cancellationPolicyId: item.cancellationPolicyId,
      bookingType: item.bookingType,
    })
    .from(item)
    .innerJoin(subcategory, eq(item.subcategoryId, subcategory.id))
    .where(eq(item.id, itemId));
  if (!row) throw new NotFoundError("item", itemId);

  const tierRows = await executor
    .select()
    .from(itemRentalPrice)
    .where(eq(itemRentalPrice.itemId, itemId));

  return {
    ...row,
    tiers: tierRows.map((t) => ({
      minDurationHours: t.minDurationHours,
      maxDurationHours: t.maxDurationHours,
      billingUnitHours: t.billingUnitHours,
      pricePerUnit: t.pricePerUnit,
    })),
  };
}

export type CartLineDetail = {
  id: string;
  itemId: string;
  deliveryGroupId: string | null;
  qty: number;
  period: Period;
  storeId: string;
  categoryId: string;
  rentSubtotal: bigint;
  deliveryFeeShare: bigint;
  deposit: bigint;
  operatorIncluded: boolean;
  cancellationPolicyId: string;
  bookingType: "instant" | "standard" | "delay";
  tiers: RentalPriceTier[];
};

/** Every line in a cart, priced. Used to rebuild promo eligibility and to build the order. */
export async function listCartLines(
  executor: Executor,
  cartId: string,
): Promise<CartLineDetail[]> {
  // No ORDER BY leaves row order to Postgres's discretion, which is free to change after any
  // UPDATE to a line (e.g. a qty change) — the cart would visibly reshuffle itself in the UI.
  // Order by insertion, so the renter's line order stays exactly what they built.
  const lines = await executor
    .select()
    .from(cartLine)
    .where(eq(cartLine.cartId, cartId))
    .orderBy(asc(cartLine.createdAt), asc(cartLine.id));
  if (lines.length === 0) return [];

  const groups = await executor
    .select()
    .from(deliveryGroup)
    .where(eq(deliveryGroup.cartId, cartId));
  const groupById = new Map(groups.map((g) => [g.id, g]));

  // Members per group, in a stable order, so the fee split below is deterministic.
  const groupMembers = new Map<string, string[]>();
  for (const line of [...lines].sort((a, b) => a.id.localeCompare(b.id))) {
    if (!line.deliveryGroupId) continue;
    const members = groupMembers.get(line.deliveryGroupId) ?? [];
    members.push(line.id);
    groupMembers.set(line.deliveryGroupId, members);
  }

  /**
   * Largest-remainder split so the shares add back up to the group's fee exactly
   * (review F1). Plain BigInt division truncates and quietly loses rupiah, which stops
   * being cosmetic the moment Fase 5 turns these shares into captured order lines.
   */
  const feeShareByLine = new Map<string, bigint>();
  for (const [groupId, members] of groupMembers) {
    const group = groupById.get(groupId);
    if (!group) continue;
    const shares = splitRupiah(group.deliveryFee, members.length);
    members.forEach((lineId, index) => feeShareByLine.set(lineId, shares[index]));
  }

  const details: CartLineDetail[] = [];
  for (const line of lines) {
    const context = await loadItemPricingContext(executor, line.itemId);
    const period = fromRangeLiteral(line.period);
    const pricing = computeLinePricing({
      tiers: context.tiers,
      period,
      qty: line.qty,
      deposit: context.deposit,
      operatorIncluded: context.operatorIncluded,
    });

    details.push({
      id: line.id,
      itemId: line.itemId,
      deliveryGroupId: line.deliveryGroupId,
      qty: line.qty,
      period,
      storeId: context.storeId,
      categoryId: context.categoryId,
      rentSubtotal: pricing.rentSubtotal,
      deliveryFeeShare: feeShareByLine.get(line.id) ?? 0n,
      deposit: context.deposit,
      operatorIncluded: context.operatorIncluded,
      cancellationPolicyId: context.cancellationPolicyId,
      bookingType: context.bookingType,
      tiers: context.tiers,
    });
  }
  return details;
}

export type AddCartLineInput = {
  /** The acting renter, from an authenticated session — never a client-supplied field (R2.2). */
  userId: string;
  cartId: string;
  itemId: string;
  qty: number;
  period: Period;
  destinationAddressId: string;
  /** Explicit courier/fleet choice. Auto-suggested via `selectFleet` when omitted. */
  fleetId?: string;
};

export type AddCartLineResult = {
  cartLineId: string;
  deliveryGroupId: string;
  fleetId: string;
  /** Populated only when combine-delivery was attempted and failed — never thrown (plan §6). */
  combineNote?: { reasons: readonly string[] };
};

/**
 * Add one cart line, evaluating combine-delivery PREVENTIVELY — at add time, not deferred
 * to checkout — per plan §6. Availability is READ ONLY here (`getAvailableQty`); no
 * `reservation` row is inserted. The actual hold is Fase 5's job (`holdSlots`), so two
 * carts can legitimately both see stock as available and only one wins at checkout — that
 * race is Fase 3's problem to solve, not this function's.
 */
export async function addCartLine(db: Database, input: AddCartLineInput): Promise<AddCartLineResult> {
  await assertOwnsCart(db, input.cartId, input.userId);
  if (input.qty <= 0) throw new ConflictError("qty harus lebih dari 0");

  const context = await loadItemPricingContext(db, input.itemId);

  const available = await getAvailableQty(db, { itemId: input.itemId, period: input.period });
  if (available < input.qty) {
    throw new ConflictError(
      `Stok tidak cukup untuk item ${input.itemId}: diminta ${input.qty}, tersedia ${available}`,
    );
  }

  const lineWeightKg = context.weightKg * input.qty;
  const lineVolumeM3 = context.volumeM3 * input.qty;

  const fleetId = input.fleetId ?? selectFleet(lineWeightKg, lineVolumeM3)?.id;
  if (!fleetId) {
    throw new ConflictError(
      `Tidak ada kurir yang muat untuk berat ${lineWeightKg}kg / volume ${lineVolumeM3}m3`,
    );
  }
  const fleet = findFleet(fleetId);
  if (!fleet) throw new ConflictError(`Kurir tidak dikenal: ${fleetId}`);
  // `input.fleetId` can be a client-supplied choice (Task 7 finding), not just `selectFleet`'s
  // auto-suggestion — `findFleet` only proves the id exists, not that it can carry this line.
  // Without this, a caller could pick e.g. "motor" (20kg/0.1m3) for a 500kg item and get a
  // delivery group created with no fleet ever actually capable of carrying it (the combine-join
  // path already re-checks capacity via `canCombineDelivery`, but the new-group paths below did
  // not).
  if (!fitsFleet(fleet, lineWeightKg, lineVolumeM3)) {
    throw new ConflictError(
      `Berat/volume ${lineWeightKg}kg / ${lineVolumeM3}m3 melebihi kapasitas ${fleet.name} (maks ${fleet.maxWeightKg}kg / ${fleet.maxVolumeM3}m3)`,
    );
  }

  const result = await db.transaction(async (tx) => {
    /**
     * Serializes against `checkout` (order/service.ts), which takes the same lock as the
     * first statement in its own transaction. Without this, nothing stops this insert from
     * landing between `checkout`'s read of the cart's lines and its `UPDATE ... SET status =
     * 'converted'` — the line joins neither the order just placed (already past that read)
     * nor any future one (the cart is converted the instant this transaction gets its turn),
     * consuming real stock for nothing. The re-check right after (fresh, inside the lock)
     * is what actually reports that outcome; the lock only makes the two operations
     * atomic with respect to each other so the check has something meaningful to see.
     * Scoped to this renter alone — every other renter's carts stay fully concurrent.
     */
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext('cart'), hashtext(${input.userId}))`);
    await assertOwnsCart(tx, input.cartId, input.userId);

    const candidateGroups = await tx
      .select()
      .from(deliveryGroup)
      .where(
        and(
          eq(deliveryGroup.cartId, input.cartId),
          eq(deliveryGroup.storeId, context.storeId),
          eq(deliveryGroup.destinationAddressId, input.destinationAddressId),
          eq(deliveryGroup.fleetId, fleetId),
        ),
      );

    const matchingGroup = candidateGroups.find((group) =>
      canJoinGroup(
        { storeId: context.storeId, destinationAddressId: input.destinationAddressId, fleetId, period: fromRangeLiteral(group.period) },
        { storeId: context.storeId, destinationAddressId: input.destinationAddressId, period: input.period },
      ),
    );

    let targetGroupId: string;
    let combineNote: AddCartLineResult["combineNote"];

    if (matchingGroup) {
      const combined: CombineCandidateLine[] = [
        {
          storeId: context.storeId,
          destinationAddressId: input.destinationAddressId,
          fleetId,
          period: fromRangeLiteral(matchingGroup.period),
          weightKg: matchingGroup.totalWeightKg,
          volumeM3: matchingGroup.totalVolumeM3,
        },
        {
          storeId: context.storeId,
          destinationAddressId: input.destinationAddressId,
          fleetId,
          period: input.period,
          weightKg: lineWeightKg,
          volumeM3: lineVolumeM3,
        },
      ];
      const combineResult = canCombineDelivery(combined);

      if (combineResult.ok) {
        await tx
          .update(deliveryGroup)
          .set({
            totalWeightKg: combineResult.totalWeightKg,
            totalVolumeM3: combineResult.totalVolumeM3,
            updatedAt: new Date(),
          })
          .where(eq(deliveryGroup.id, matchingGroup.id));
        targetGroupId = matchingGroup.id;
      } else {
        // Same store/destination/courier/period, but capacity says no — plan §6's 5th
        // condition failed. Ship separately rather than crash or silently oversell a fleet.
        const [newGroup] = await tx
          .insert(deliveryGroup)
          .values({
            cartId: input.cartId,
            storeId: context.storeId,
            destinationAddressId: input.destinationAddressId,
            fleetId,
            period: toRangeLiteral(input.period),
            totalWeightKg: lineWeightKg,
            totalVolumeM3: lineVolumeM3,
            deliveryFee: fleet.baseFee,
          })
          .returning({ id: deliveryGroup.id });
        targetGroupId = newGroup.id;
        combineNote = { reasons: combineResult.reasons };
      }
    } else {
      const [newGroup] = await tx
        .insert(deliveryGroup)
        .values({
          cartId: input.cartId,
          storeId: context.storeId,
          destinationAddressId: input.destinationAddressId,
          fleetId,
          period: toRangeLiteral(input.period),
          totalWeightKg: lineWeightKg,
          totalVolumeM3: lineVolumeM3,
          deliveryFee: fleet.baseFee,
        })
        .returning({ id: deliveryGroup.id });
      targetGroupId = newGroup.id;
    }

    const [line] = await tx
      .insert(cartLine)
      .values({
        cartId: input.cartId,
        itemId: input.itemId,
        deliveryGroupId: targetGroupId,
        qty: input.qty,
        period: toRangeLiteral(input.period),
      })
      .returning({ id: cartLine.id });

    return { cartLineId: line.id, deliveryGroupId: targetGroupId, fleetId, combineNote };
  });

  await revalidateCartPromo(db, input.cartId);
  return result;
}

/** Recompute a group's totals from its remaining lines; delete the group once it is empty. */
async function recomputeGroupTotals(db: Database, groupId: string): Promise<void> {
  const lines = await db.select().from(cartLine).where(eq(cartLine.deliveryGroupId, groupId));

  if (lines.length === 0) {
    await db.delete(deliveryGroup).where(eq(deliveryGroup.id, groupId));
    return;
  }

  let totalWeightKg = 0;
  let totalVolumeM3 = 0;
  for (const line of lines) {
    const context = await loadItemPricingContext(db, line.itemId);
    totalWeightKg += context.weightKg * line.qty;
    totalVolumeM3 += context.volumeM3 * line.qty;
  }

  await db
    .update(deliveryGroup)
    .set({ totalWeightKg, totalVolumeM3, updatedAt: new Date() })
    .where(eq(deliveryGroup.id, groupId));
}

export async function removeCartLine(db: Database, cartLineId: string, userId: string): Promise<void> {
  const line = await assertOwnsCartLine(db, cartLineId, userId);

  await db.delete(cartLine).where(eq(cartLine.id, cartLineId));
  if (line.deliveryGroupId) await recomputeGroupTotals(db, line.deliveryGroupId);
  await revalidateCartPromo(db, line.cartId);
}

/**
 * Change quantity in place. If the new weight/volume no longer fits the group's fleet,
 * this rejects clearly rather than silently leaving an over-capacity group on record.
 */
export async function updateCartLineQty(
  db: Database,
  cartLineId: string,
  qty: number,
  userId: string,
): Promise<void> {
  const line = await assertOwnsCartLine(db, cartLineId, userId);
  if (qty <= 0) throw new ConflictError("qty harus lebih dari 0");

  const period = fromRangeLiteral(line.period);
  const available = await getAvailableQty(db, { itemId: line.itemId, period });
  if (available < qty) {
    throw new ConflictError(`Stok tidak cukup: diminta ${qty}, tersedia ${available}`);
  }

  if (line.deliveryGroupId) {
    const [group] = await db
      .select()
      .from(deliveryGroup)
      .where(eq(deliveryGroup.id, line.deliveryGroupId));
    if (group) {
      const context = await loadItemPricingContext(db, line.itemId);
      const oldWeight = context.weightKg * line.qty;
      const oldVolume = context.volumeM3 * line.qty;
      const newWeight = context.weightKg * qty;
      const newVolume = context.volumeM3 * qty;
      const fleet = findFleet(group.fleetId);

      const projectedWeight = group.totalWeightKg - oldWeight + newWeight;
      const projectedVolume = group.totalVolumeM3 - oldVolume + newVolume;

      if (fleet && (projectedWeight > fleet.maxWeightKg || projectedVolume > fleet.maxVolumeM3)) {
        throw new ConflictError(
          `Perubahan qty membuat grup pengiriman melebihi kapasitas ${fleet.name} (${projectedWeight}kg > ${fleet.maxWeightKg}kg)`,
        );
      }
    }
  }

  await db.update(cartLine).set({ qty, updatedAt: new Date() }).where(eq(cartLine.id, cartLineId));
  if (line.deliveryGroupId) await recomputeGroupTotals(db, line.deliveryGroupId);
  await revalidateCartPromo(db, line.cartId);
}

async function buildPromoCartLines(db: Database, cartId: string): Promise<PromoCartLine[]> {
  const lines = await listCartLines(db, cartId);
  return lines.map((line) => ({
    storeId: line.storeId,
    categoryId: line.categoryId,
    rentSubtotal: line.rentSubtotal,
    deliveryFee: line.deliveryFeeShare,
  }));
}

/**
 * Apply a promo to a cart as a VALIDATION SNAPSHOT (review C1's freeze is Fase 5's job,
 * at checkout). No quota is reserved here — see the schema comment on `cart.promoCodeId`
 * for why reserving this early would reopen review C2's over-sell bug.
 */
export async function applyPromoToCart(
  db: Database,
  input: { cartId: string; promoCodeId: string; userId: string; now?: Date },
): Promise<PromoApplication> {
  const now = input.now ?? new Date();
  const definition = await loadPromoDefinition(db, input.promoCodeId);
  if (!definition) throw new NotFoundError("promoCode", input.promoCodeId);

  const lines = await buildPromoCartLines(db, input.cartId);
  const consumingCount = await countConsumingUsages(db, input.promoCodeId);
  const userConsumingCount = await countUserConsumingUsages(db, input.promoCodeId, input.userId);

  const application = applyPromo({
    promo: definition,
    lines,
    now,
    consumingCount,
    userConsumingCount,
  });

  if (!application.ok) {
    // Nothing was ever attached to the cart; there is nothing to preserve on failure here
    // (contrast with `revalidateCartPromo`, which must not clear an already-applied code).
    return application;
  }

  await db
    .update(cart)
    .set({
      promoCodeId: input.promoCodeId,
      promoDiscountSnapshot: application.discount,
      promoInvalidReason: null,
      promoValidatedAt: now,
      updatedAt: now,
    })
    .where(eq(cart.id, input.cartId));

  return application;
}

export async function removePromoFromCart(db: Database, cartId: string): Promise<void> {
  await db
    .update(cart)
    .set({
      promoCodeId: null,
      promoDiscountSnapshot: null,
      promoInvalidReason: null,
      promoValidatedAt: new Date(),
      updatedAt: new Date(),
    })
    .where(eq(cart.id, cartId));
}

/**
 * Re-check an already-applied promo after the cart changed. On failure this keeps
 * `promoCodeId` and records WHY in `promoInvalidReason` — it never clears the code
 * quietly. The caller is expected to surface that reason to the renter explicitly.
 */
export async function revalidateCartPromo(db: Database, cartId: string): Promise<PromoApplication | null> {
  const [cartRow] = await db.select().from(cart).where(eq(cart.id, cartId));
  if (!cartRow) throw new NotFoundError("cart", cartId);
  if (!cartRow.promoCodeId) return null;

  const definition = await loadPromoDefinition(db, cartRow.promoCodeId);
  const now = new Date();

  if (!definition) {
    await db
      .update(cart)
      .set({ promoDiscountSnapshot: null, promoInvalidReason: "not_active", promoValidatedAt: now, updatedAt: now })
      .where(eq(cart.id, cartId));
    return { ok: false, reason: "not_active" };
  }

  const lines = await buildPromoCartLines(db, cartId);
  const consumingCount = await countConsumingUsages(db, cartRow.promoCodeId);
  const userConsumingCount = await countUserConsumingUsages(db, cartRow.promoCodeId, cartRow.renterId);

  const application = applyPromo({ promo: definition, lines, now, consumingCount, userConsumingCount });

  if (application.ok) {
    await db
      .update(cart)
      .set({
        promoDiscountSnapshot: application.discount,
        promoInvalidReason: null,
        promoValidatedAt: now,
        updatedAt: now,
      })
      .where(eq(cart.id, cartId));
  } else {
    await db
      .update(cart)
      .set({
        promoDiscountSnapshot: null,
        promoInvalidReason: application.reason,
        promoValidatedAt: now,
        updatedAt: now,
      })
      .where(eq(cart.id, cartId));
  }

  return application;
}
