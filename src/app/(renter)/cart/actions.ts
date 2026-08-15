"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import { db } from "@/db/client";
import { requireSession } from "@/lib/session";
import { toActionResult, type ActionResult } from "@/lib/action-result";
import { NotFoundError, UnauthorizedError, ValidationError } from "@/lib/errors";
import * as cartService from "@/modules/cart/service";
import * as cartQueries from "@/modules/cart/queries";
import * as promoQueries from "@/modules/promo/queries";
import type { PromoApplication } from "@/modules/promo/policy";

/**
 * `cart.service.addCartLine` / `removeCartLine` / `updateCartLineQty` do NOT check
 * `cart.renterId` themselves (UI plan §2.1's flagged exception), so this layer must. Written
 * ONCE here rather than repeated ad hoc at each call site.
 *
 * `cartLineId` is the only cart identifier any action here accepts from the client, so it is
 * the only one that needs a guard: every cart-LEVEL operation below derives the cart from
 * the session instead of trusting an id off the wire, which makes those inherently owned.
 * Ownership is re-read from the database keyed on the supplied line id — never on a renter
 * id the client sent, which would be trivially forged.
 */
async function assertOwnsCartLine(cartLineId: string, renterId: string): Promise<void> {
  const owner = await cartQueries.getCartLineOwner(db, cartLineId);
  if (!owner) throw new NotFoundError("cartLine", cartLineId);
  if (owner.renterId !== renterId) {
    throw new UnauthorizedError("Cart ini bukan milik Anda");
  }
}

const addToCartSchema = z.object({
  itemId: z.string().min(1),
  qty: z.number().int().positive(),
  start: z.string().min(1),
  end: z.string().min(1),
  destinationAddressId: z.string().min(1),
  fleetId: z.string().optional(),
});
export type AddToCartInput = z.infer<typeof addToCartSchema>;

export async function addToCartAction(
  input: AddToCartInput,
): Promise<ActionResult<{ cartLineId: string; combineNote: string | null }>> {
  return toActionResult(async () => {
    const session = await requireSession();
    const parsed = addToCartSchema.safeParse(input);
    if (!parsed.success) throw new ValidationError(parsed.error.issues[0]?.message ?? "Input tidak valid");

    const start = new Date(parsed.data.start);
    const end = new Date(parsed.data.end);
    if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime())) {
      throw new ValidationError("Periode sewa tidak valid");
    }

    const cartId = await cartQueries.getOrCreateCartForUser(db, session.user.id);
    const result = await cartService.addCartLine(db, {
      userId: session.user.id,
      cartId,
      itemId: parsed.data.itemId,
      qty: parsed.data.qty,
      period: { start, end },
      destinationAddressId: parsed.data.destinationAddressId,
      fleetId: parsed.data.fleetId,
    });

    revalidatePath("/cart");
    return {
      cartLineId: result.cartLineId,
      // Surfaced, never swallowed: the renter must learn their line could not join an
      // existing delivery group and why.
      combineNote: result.combineNote ? result.combineNote.reasons.join(", ") : null,
    };
  });
}

export async function updateQtyAction(cartLineId: string, qty: number): Promise<ActionResult<void>> {
  return toActionResult(async () => {
    const session = await requireSession();
    if (!Number.isInteger(qty) || qty <= 0) throw new ValidationError("Jumlah harus bilangan positif");

    await assertOwnsCartLine(cartLineId, session.user.id);
    await cartService.updateCartLineQty(db, cartLineId, qty, session.user.id);
    revalidatePath("/cart");
  });
}

export async function removeLineAction(cartLineId: string): Promise<ActionResult<void>> {
  return toActionResult(async () => {
    const session = await requireSession();
    await assertOwnsCartLine(cartLineId, session.user.id);
    await cartService.removeCartLine(db, cartLineId, session.user.id);
    revalidatePath("/cart");
  });
}

/**
 * "Hapus semua item dari toko ini" (Phase 9b-1) — a thin loop over the same `removeCartLine`
 * used above, one call per id. Each id is still ownership-checked individually via
 * `assertOwnsCartLine`, so a stale or foreign id in the batch fails closed on that one line
 * rather than silently skipping it or trusting the batch as a whole.
 */
export async function removeStoreLinesAction(cartLineIds: string[]): Promise<ActionResult<void>> {
  return toActionResult(async () => {
    const session = await requireSession();
    if (cartLineIds.length === 0) return;

    for (const cartLineId of cartLineIds) {
      await assertOwnsCartLine(cartLineId, session.user.id);
      await cartService.removeCartLine(db, cartLineId, session.user.id);
    }
    revalidatePath("/cart");
  });
}

export async function applyPromoAction(code: string): Promise<ActionResult<PromoApplication>> {
  return toActionResult(async () => {
    const session = await requireSession();
    const trimmed = code.trim();
    if (!trimmed) throw new ValidationError("Kode promo wajib diisi");

    const cartRow = await cartQueries.getActiveCartForUser(db, session.user.id);
    if (!cartRow) throw new NotFoundError("cart", session.user.id);

    const promo = await promoQueries.getPromoCodeByCode(db, trimmed);
    if (!promo) throw new NotFoundError("promoCode", trimmed);

    const application = await cartService.applyPromoToCart(db, {
      cartId: cartRow.id,
      promoCodeId: promo.id,
      userId: session.user.id,
    });

    revalidatePath("/cart");
    // A rejected promo is a legitimate outcome, not an error — the reason is returned so
    // the page can show it verbatim.
    return application;
  });
}

export async function removePromoAction(): Promise<ActionResult<void>> {
  return toActionResult(async () => {
    const session = await requireSession();
    const cartRow = await cartQueries.getActiveCartForUser(db, session.user.id);
    if (!cartRow) throw new NotFoundError("cart", session.user.id);

    await cartService.removePromoFromCart(db, cartRow.id);
    revalidatePath("/cart");
  });
}
