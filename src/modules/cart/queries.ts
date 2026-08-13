import { and, eq } from "drizzle-orm";
import type { Database, Executor } from "@/db/executor";
import { cart, cartLine, deliveryGroup } from "@/db/schema/cart";
import { item, itemImage, store } from "@/db/schema/catalog";
import { userAddress } from "@/db/schema/identity";
import { createCart } from "./service";

/** Read-only cart queries feeding the UI (mirrors `notification/queries.ts`'s pattern). */

export type CartRow = typeof cart.$inferSelect;

/** The renter's live cart, or `null`. Never creates one — see `getOrCreateCartForUser`. */
export async function getActiveCartForUser(
  executor: Executor,
  renterId: string,
): Promise<CartRow | null> {
  const [row] = await executor
    .select()
    .from(cart)
    .where(and(eq(cart.renterId, renterId), eq(cart.status, "active")))
    .limit(1);
  return row ?? null;
}

/**
 * Get-or-create idiom. Wires two existing primitives together (the read above and
 * `cart.service.createCart`) — it adds no policy of its own.
 */
export async function getOrCreateCartForUser(db: Database, renterId: string): Promise<string> {
  const existing = await getActiveCartForUser(db, renterId);
  if (existing) return existing.id;
  return createCart(db, renterId);
}

/**
 * Ownership lookup for a single cart line, so a Server Action can verify the caller owns
 * the cart BEFORE calling `cart.service.{removeCartLine,updateCartLineQty}` — those three
 * mutations do not check `cart.renterId` themselves (UI plan §2.1's flagged exception).
 */
export async function getCartLineOwner(
  executor: Executor,
  cartLineId: string,
): Promise<{ cartId: string; renterId: string } | null> {
  const [row] = await executor
    .select({ cartId: cart.id, renterId: cart.renterId })
    .from(cartLine)
    .innerJoin(cart, eq(cartLine.cartId, cart.id))
    .where(eq(cartLine.id, cartLineId))
    .limit(1);
  return row ?? null;
}

export type CartLineDisplay = {
  id: string;
  itemId: string;
  itemName: string;
  itemSlug: string;
  imageUrl: string | null;
  storeName: string;
  storeSlug: string;
  qty: number;
  deliveryGroupId: string | null;
};

/**
 * The presentation half of the cart page: names, slugs and images that `listCartLines`
 * (which returns pricing, not display data) deliberately does not carry. Keyed by line id
 * so the page can zip the two together without a second round of pricing logic.
 */
export async function listCartLineDisplays(
  executor: Executor,
  cartId: string,
): Promise<CartLineDisplay[]> {
  const rows = await executor
    .select({
      id: cartLine.id,
      itemId: cartLine.itemId,
      itemName: item.name,
      itemSlug: item.slug,
      storeName: store.name,
      storeSlug: store.slug,
      qty: cartLine.qty,
      deliveryGroupId: cartLine.deliveryGroupId,
    })
    .from(cartLine)
    .innerJoin(item, eq(cartLine.itemId, item.id))
    .innerJoin(store, eq(item.storeId, store.id))
    .where(eq(cartLine.cartId, cartId));

  if (rows.length === 0) return [];

  const images = await executor
    .select({ itemId: itemImage.itemId, url: itemImage.url })
    .from(itemImage)
    .orderBy(itemImage.sortOrder);
  const firstImage = new Map<string, string>();
  for (const image of images) if (!firstImage.has(image.itemId)) firstImage.set(image.itemId, image.url);

  return rows.map((row) => ({ ...row, imageUrl: firstImage.get(row.itemId) ?? null }));
}

export type DeliveryGroupDisplay = {
  id: string;
  fleetId: string;
  deliveryFee: bigint;
  addressLabel: string;
  addressFull: string;
};

export async function listDeliveryGroups(
  executor: Executor,
  cartId: string,
): Promise<DeliveryGroupDisplay[]> {
  return executor
    .select({
      id: deliveryGroup.id,
      fleetId: deliveryGroup.fleetId,
      deliveryFee: deliveryGroup.deliveryFee,
      addressLabel: userAddress.label,
      addressFull: userAddress.fullAddress,
    })
    .from(deliveryGroup)
    .innerJoin(userAddress, eq(deliveryGroup.destinationAddressId, userAddress.id))
    .where(eq(deliveryGroup.cartId, cartId));
}
