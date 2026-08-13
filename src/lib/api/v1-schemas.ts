import { z } from "zod";

/**
 * The request contract for `/api/v1`, declared once.
 *
 * These schemas are the ONLY description of what each endpoint accepts. Routes parse with
 * them, and `lib/api/openapi.ts` runs `z.toJSONSchema()` over the same objects to publish the
 * spec — so the document and the validator cannot disagree, because there is nothing to keep
 * in sync. A hand-written spec drifts the first time a parameter changes and nobody notices
 * until a client trusts the wrong document.
 *
 * Everything arrives as a query string, so numbers are declared as coercions rather than
 * `z.number()`: `?limit=20` is the string `"20"`, and a schema that demands a number would
 * reject every real request.
 */

/** Shared paging shape. `cursor` is opaque to clients — its meaning differs per endpoint. */
const paging = {
  cursor: z.string().min(1).optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
};

export const listItemsQuery = z
  .object({
    categorySlug: z.string().min(1).optional(),
    city: z.string().min(1).optional(),
    storeId: z.string().min(1).optional(),
    minPrice: z.coerce.number().int().nonnegative().optional(),
    maxPrice: z.coerce.number().int().nonnegative().optional(),
    ...paging,
  })
  .strict();

export const searchQuery = z
  .object({
    q: z.string().min(1).optional(),
    categorySlug: z.string().min(1).optional(),
    city: z.string().min(1).optional(),
    lat: z.coerce.number().min(-90).max(90).optional(),
    lng: z.coerce.number().min(-180).max(180).optional(),
    radiusKm: z.coerce.number().positive().max(500).optional(),
    sort: z.enum(["relevance", "popular", "price_asc", "price_desc", "distance"]).optional(),
    ...paging,
  })
  .strict()
  /**
   * A half-specified pinpoint is a client bug, not a filter. Accepting `lat` without `lng`
   * would silently ignore both and return the whole catalogue — the worst kind of wrong,
   * because it looks like it worked.
   */
  .refine((value) => (value.lat === undefined) === (value.lng === undefined), {
    message: "lat dan lng harus diisi bersamaan",
    path: ["lat"],
  });

export const listOrdersQuery = z.object({ ...paging }).strict();

export const listNotificationsQuery = z.object({ ...paging }).strict();

/** Path parameters, validated for the same reason query strings are. */
export const itemSlugParam = z.object({ slug: z.string().min(1) }).strict();
export const orderIdParam = z.object({ orderId: z.string().min(1) }).strict();
export const notificationIdParam = z.object({ notificationId: z.string().min(1) }).strict();
export const disputeIdParam = z.object({ disputeId: z.string().min(1) }).strict();

/**
 * Money on the wire is a decimal STRING, never a JSON number.
 *
 * Rupiah are `bigint` server-side; a JSON number silently loses precision above 2^53, which
 * turns a rounding bug into a money bug. The same convention the Server Actions use.
 */
const rupiahString = z
  .string()
  .regex(/^\d+$/, "Nominal harus berupa angka bulat non-negatif dalam bentuk string");

/**
 * Request bodies for the v1 mutations.
 *
 * No actor field anywhere on purpose: the caller is `resolveApiActor(req)`, so there is no
 * `renterId`/`userId` in the payload to tamper with. `.strict()` makes an attempt to smuggle
 * one a 400 rather than a silently ignored field.
 */
export const checkoutBody = z.object({ cartId: z.string().min(1) }).strict();

export const withdrawalBody = z
  .object({
    scope: z.enum(["renter", "vendor"]),
    /** `user.id` for a renter withdrawal, `store.id` for a vendor one — the service verifies ownership. */
    scopeId: z.string().min(1),
    amount: rupiahString,
    bankInfoId: z.string().min(1),
  })
  .strict();

export const disputeOpenBody = z
  .object({
    orderLineId: z.string().min(1),
    reason: z.string().trim().min(1, "Alasan wajib diisi").max(2000),
    /** Advisory only — the admin decides the actual split. */
    claimAmount: rupiahString.optional(),
  })
  .strict();

export const disputeMessageBody = z
  .object({ body: z.string().trim().min(1, "Pesan tidak boleh kosong").max(4000) })
  .strict();

export type ListItemsQuery = z.infer<typeof listItemsQuery>;
export type SearchQueryInput = z.infer<typeof searchQuery>;
export type ListOrdersQuery = z.infer<typeof listOrdersQuery>;
export type ListNotificationsQuery = z.infer<typeof listNotificationsQuery>;
export type CheckoutBody = z.infer<typeof checkoutBody>;
export type WithdrawalBody = z.infer<typeof withdrawalBody>;
export type DisputeOpenBody = z.infer<typeof disputeOpenBody>;
export type DisputeMessageBody = z.infer<typeof disputeMessageBody>;
