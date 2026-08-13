import type { OrderLineStatus } from "@/modules/order/policy";

/**
 * Client-safe serialized shape — kept in its own file, no `db` import, per the lesson from
 * the renter order detail page (UI plan §12): a client component importing a type from a
 * module that ALSO exports a `db`-touching function leaks the Postgres driver into the
 * browser bundle even if the component only uses the type.
 */
export type VendorLineView = {
  id: string;
  itemName: string;
  status: OrderLineStatus;
  qty: number;
  renterName: string;
  capturedTotal: string;
  createdAt: string;
};
