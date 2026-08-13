import { and, desc, eq, gte, inArray, lt, lte, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import type { Executor } from "@/db/executor";
import { order, orderLine, orderLineStatusHistory } from "@/db/schema/order";
import { item, store } from "@/db/schema/catalog";
import { user, userAddress } from "@/db/schema/identity";
import { deliveryGroup } from "@/db/schema/cart";
import { fromRangeLiteral, type Period } from "@/modules/availability/period";
import { deriveOrderStatus, type OrderLineStatus } from "./policy";
import type { Rupiah } from "@/lib/money";

/** Read-only order queries feeding the renter-facing UI (mirrors `notification/queries.ts`'s pattern). */

export type OrderLineStatusHistoryEntry = {
  fromStatus: OrderLineStatus | null;
  toStatus: OrderLineStatus;
  reason: string | null;
  createdAt: Date;
};

export type OrderLineWithDetail = {
  id: string;
  itemId: string;
  itemName: string;
  itemSlug: string;
  storeId: string;
  storeName: string;
  storeSlug: string;
  status: OrderLineStatus;
  qty: number;
  period: Period;
  cancelReason: string | null;
  disputeWindowEndsAt: Date | null;
  cancellationPolicyId: string;
  // Frozen pricing snapshot (review C1) — never recomputed, exactly what checkout charged.
  rentSubtotal: Rupiah;
  renterFee: Rupiah;
  depositTotal: Rupiah;
  deliveryFee: Rupiah;
  capturedTotal: Rupiah;
  /**
   * Stamped once, by whichever path completed the line, and never moves again (review
   * modules/dispute/review.ts's `assertReviewable`). Exposed here so the UI can compute the
   * same 30-day review window the server enforces (audit U1.5) without a second definition
   * of "still reviewable" drifting from `REVIEW_WINDOW_DAYS`.
   */
  settledAt: Date | null;
  statusHistory: OrderLineStatusHistoryEntry[];
};

export type OrderWithLines = {
  id: string;
  renterId: string;
  createdAt: Date;
  capturedTotal: Rupiah;
  promoDiscount: Rupiah;
  /** `deriveOrderStatus` over `lines` — never stored, per plan §4. */
  aggregateStatus: OrderLineStatus;
  lines: OrderLineWithDetail[];
};

/** `null` for an order that does not exist OR does not belong to `renterId` — same as not found, deliberately not distinguished (no ownership-probing via error message). */
export async function getOrderForRenter(
  executor: Executor,
  input: { orderId: string; renterId: string },
): Promise<OrderWithLines | null> {
  const [orderRow] = await executor
    .select()
    .from(order)
    .where(and(eq(order.id, input.orderId), eq(order.renterId, input.renterId)));
  if (!orderRow) return null;

  const lineRows = await executor
    .select({
      id: orderLine.id,
      itemId: orderLine.itemId,
      itemName: item.name,
      itemSlug: item.slug,
      storeId: orderLine.storeId,
      storeName: store.name,
      storeSlug: store.slug,
      status: orderLine.status,
      qty: orderLine.qty,
      period: orderLine.period,
      cancelReason: orderLine.cancelReason,
      disputeWindowEndsAt: orderLine.disputeWindowEndsAt,
      cancellationPolicyId: orderLine.cancellationPolicyId,
      rentSubtotal: orderLine.rentSubtotal,
      renterFee: orderLine.renterFee,
      depositTotal: orderLine.depositTotal,
      deliveryFee: orderLine.deliveryFee,
      capturedTotal: orderLine.capturedTotal,
      settledAt: orderLine.settledAt,
    })
    .from(orderLine)
    .innerJoin(item, eq(orderLine.itemId, item.id))
    .innerJoin(store, eq(orderLine.storeId, store.id))
    .where(eq(orderLine.orderId, orderRow.id));

  const lineIds = lineRows.map((row) => row.id);
  const historyRows =
    lineIds.length === 0
      ? []
      : await executor
          .select({
            orderLineId: orderLineStatusHistory.orderLineId,
            fromStatus: orderLineStatusHistory.fromStatus,
            toStatus: orderLineStatusHistory.toStatus,
            reason: orderLineStatusHistory.reason,
            createdAt: orderLineStatusHistory.createdAt,
          })
          .from(orderLineStatusHistory)
          .where(inArray(orderLineStatusHistory.orderLineId, lineIds))
          .orderBy(orderLineStatusHistory.createdAt);

  const historyByLine = new Map<string, OrderLineStatusHistoryEntry[]>();
  for (const row of historyRows) {
    const list = historyByLine.get(row.orderLineId) ?? [];
    list.push({ fromStatus: row.fromStatus, toStatus: row.toStatus, reason: row.reason, createdAt: row.createdAt });
    historyByLine.set(row.orderLineId, list);
  }

  const lines: OrderLineWithDetail[] = lineRows.map((row) => ({
    ...row,
    period: fromRangeLiteral(row.period),
    statusHistory: historyByLine.get(row.id) ?? [],
  }));

  return {
    id: orderRow.id,
    renterId: orderRow.renterId,
    createdAt: orderRow.createdAt,
    capturedTotal: orderRow.capturedTotal,
    promoDiscount: orderRow.promoDiscount,
    aggregateStatus: deriveOrderStatus(lines.map((line) => line.status)),
    lines,
  };
}

export type OrderSummary = {
  id: string;
  createdAt: Date;
  capturedTotal: Rupiah;
  aggregateStatus: OrderLineStatus;
  itemCount: number;
  firstItemName: string;
};

/**
 * Cursor is the last row's `createdAt` in epoch milliseconds — same convention as
 * `catalog/queries.ts`'s listings. Two orders sharing the exact millisecond would skip one
 * on the boundary; acceptable at this scale, not worth a compound keyset cursor yet.
 */
export async function listOrdersForRenter(
  executor: Executor,
  input: { renterId: string; cursor?: string; limit?: number },
): Promise<{ orders: OrderSummary[]; nextCursor: string | null }> {
  const limit = input.limit ?? 20;

  const conditions = [eq(order.renterId, input.renterId)];
  if (input.cursor) conditions.push(lt(order.createdAt, new Date(Number(input.cursor))));

  const orderRows = await executor
    .select()
    .from(order)
    .where(and(...conditions))
    .orderBy(desc(order.createdAt))
    .limit(limit + 1);

  const page = orderRows.slice(0, limit);
  const nextCursor = orderRows.length > limit ? page[page.length - 1].createdAt.getTime().toString() : null;
  if (page.length === 0) return { orders: [], nextCursor: null };

  const orderIds = page.map((row) => row.id);
  const lineRows = await executor
    .select({ orderId: orderLine.orderId, status: orderLine.status, itemName: item.name })
    .from(orderLine)
    .innerJoin(item, eq(orderLine.itemId, item.id))
    .where(inArray(orderLine.orderId, orderIds));

  const linesByOrder = new Map<string, { status: OrderLineStatus; itemName: string }[]>();
  for (const row of lineRows) {
    const list = linesByOrder.get(row.orderId) ?? [];
    list.push({ status: row.status, itemName: row.itemName });
    linesByOrder.set(row.orderId, list);
  }

  return {
    orders: page.map((row) => {
      const lines = linesByOrder.get(row.id) ?? [];
      return {
        id: row.id,
        createdAt: row.createdAt,
        capturedTotal: row.capturedTotal,
        aggregateStatus: deriveOrderStatus(lines.map((line) => line.status)),
        itemCount: lines.length,
        firstItemName: lines[0]?.itemName ?? "",
      };
    }),
    nextCursor,
  };
}

// ---------------------------------------------------------------------------
// Vendor-facing reads (UI plan §13)
// ---------------------------------------------------------------------------

export type VendorOrderLineSummary = {
  id: string;
  orderId: string;
  itemId: string;
  itemName: string;
  status: OrderLineStatus;
  qty: number;
  period: Period;
  capturedTotal: Rupiah;
  createdAt: Date;
  renterName: string;
};

/** The vendor's order-line queue — joined through `store` on `ownerId`, per UI plan §13. */
export async function listOrderLinesForVendor(
  executor: Executor,
  input: {
    vendorUserId: string;
    status?: OrderLineStatus | readonly OrderLineStatus[];
    cursor?: string;
    limit?: number;
  },
): Promise<{ lines: VendorOrderLineSummary[]; nextCursor: string | null }> {
  const limit = input.limit ?? 20;

  const conditions = [eq(store.ownerId, input.vendorUserId)];
  if (input.status) {
    const statuses = Array.isArray(input.status) ? input.status : [input.status];
    conditions.push(inArray(orderLine.status, statuses as OrderLineStatus[]));
  }
  if (input.cursor) conditions.push(lt(orderLine.createdAt, new Date(Number(input.cursor))));

  const rows = await executor
    .select({
      id: orderLine.id,
      orderId: orderLine.orderId,
      itemId: orderLine.itemId,
      itemName: item.name,
      status: orderLine.status,
      qty: orderLine.qty,
      period: orderLine.period,
      capturedTotal: orderLine.capturedTotal,
      createdAt: orderLine.createdAt,
      renterName: user.name,
    })
    .from(orderLine)
    .innerJoin(store, eq(orderLine.storeId, store.id))
    .innerJoin(item, eq(orderLine.itemId, item.id))
    .innerJoin(order, eq(orderLine.orderId, order.id))
    .innerJoin(user, eq(order.renterId, user.id))
    .where(and(...conditions))
    .orderBy(desc(orderLine.createdAt))
    .limit(limit + 1);

  const page = rows.slice(0, limit);
  const nextCursor = rows.length > limit ? page[page.length - 1].createdAt.getTime().toString() : null;

  return {
    lines: page.map((row) => ({ ...row, period: fromRangeLiteral(row.period) })),
    nextCursor,
  };
}

export type VendorOrderLineDetail = {
  id: string;
  orderId: string;
  storeId: string;
  itemId: string;
  itemName: string;
  itemSlug: string;
  itemWeightKg: number;
  itemVolumeM3: number;
  itemReplacementValue: Rupiah;
  status: OrderLineStatus;
  qty: number;
  period: Period;
  deliveryGroupRef: string | null;
  cancelReason: string | null;
  disputeWindowEndsAt: Date | null;
  capturedTotal: Rupiah;
  rentSubtotal: Rupiah;
  renterFee: Rupiah;
  depositTotal: Rupiah;
  deliveryFee: Rupiah;
  createdAt: Date;
  /** See `OrderLineWithDetail.settledAt` — same field, same reason (audit U1.5). */
  settledAt: Date | null;
  renterId: string;
  renterName: string;
  renterPhone: string | null;
  storeName: string;
  storeDescription: string | null;
  storeCity: string;
  storeProvince: string;
  /** The vendor's own contact phone — stands in for a pickup/origin phone `store` has no column for (UI plan §10's flagged gap). */
  vendorPhone: string | null;
  statusHistory: OrderLineStatusHistoryEntry[];
  /**
   * `orderLine.deliveryGroupRef` is a plain text column, not a foreign key (the group's
   * row lifetime is decoupled from the order's — see the schema comment), so this can only
   * ever be a best-effort lookup. `null` whenever the line is a self-pickup line
   * (`deliveryGroupRef` itself is null) OR the referenced group no longer exists.
   */
  destination: {
    label: string;
    fullAddress: string;
    city: string;
    province: string;
    postalCode: string;
  } | null;
};

const vendorUser = alias(user, "vendorUser");

/** Ownership-checked (`store.ownerId = vendorUserId`) single order-line read for `/vendor/orders/[orderLineId]`. */
export async function getOrderLineForVendor(
  executor: Executor,
  input: { orderLineId: string; vendorUserId: string },
): Promise<VendorOrderLineDetail | null> {
  const [row] = await executor
    .select({
      id: orderLine.id,
      orderId: orderLine.orderId,
      storeId: orderLine.storeId,
      itemId: orderLine.itemId,
      itemName: item.name,
      itemSlug: item.slug,
      itemWeightKg: item.weightKg,
      itemVolumeM3: item.volumeM3,
      itemReplacementValue: item.replacementValue,
      status: orderLine.status,
      qty: orderLine.qty,
      period: orderLine.period,
      deliveryGroupRef: orderLine.deliveryGroupRef,
      cancelReason: orderLine.cancelReason,
      disputeWindowEndsAt: orderLine.disputeWindowEndsAt,
      capturedTotal: orderLine.capturedTotal,
      rentSubtotal: orderLine.rentSubtotal,
      renterFee: orderLine.renterFee,
      depositTotal: orderLine.depositTotal,
      deliveryFee: orderLine.deliveryFee,
      createdAt: orderLine.createdAt,
      settledAt: orderLine.settledAt,
      renterId: order.renterId,
      renterName: user.name,
      renterPhone: user.phone,
      storeName: store.name,
      storeDescription: store.description,
      storeCity: store.city,
      storeProvince: store.province,
      vendorPhone: vendorUser.phone,
    })
    .from(orderLine)
    .innerJoin(store, eq(orderLine.storeId, store.id))
    .innerJoin(item, eq(orderLine.itemId, item.id))
    .innerJoin(order, eq(orderLine.orderId, order.id))
    .innerJoin(user, eq(order.renterId, user.id))
    .innerJoin(vendorUser, eq(store.ownerId, vendorUser.id))
    .where(and(eq(orderLine.id, input.orderLineId), eq(store.ownerId, input.vendorUserId)));

  if (!row) return null;

  let destination: VendorOrderLineDetail["destination"] = null;
  if (row.deliveryGroupRef) {
    const [addr] = await executor
      .select({
        label: userAddress.label,
        fullAddress: userAddress.fullAddress,
        city: userAddress.city,
        province: userAddress.province,
        postalCode: userAddress.postalCode,
      })
      .from(deliveryGroup)
      .innerJoin(userAddress, eq(deliveryGroup.destinationAddressId, userAddress.id))
      .where(eq(deliveryGroup.id, row.deliveryGroupRef));
    destination = addr ?? null;
  }

  const historyRows = await executor
    .select({
      fromStatus: orderLineStatusHistory.fromStatus,
      toStatus: orderLineStatusHistory.toStatus,
      reason: orderLineStatusHistory.reason,
      createdAt: orderLineStatusHistory.createdAt,
    })
    .from(orderLineStatusHistory)
    .where(eq(orderLineStatusHistory.orderLineId, row.id))
    .orderBy(orderLineStatusHistory.createdAt);

  return { ...row, period: fromRangeLiteral(row.period), destination, statusHistory: historyRows };
}

// ---------------------------------------------------------------------------
// Admin-facing reads (sisa Fase 13, non-financial) — same shapes as the renter/vendor
// reads above, minus the ownership filter an admin operates without.
// ---------------------------------------------------------------------------

/** `getOrderForRenter` without the `renterId` ownership filter — an admin may open any order. */
export async function getOrderForAdmin(
  executor: Executor,
  orderId: string,
): Promise<(OrderWithLines & { renterName: string; renterEmail: string }) | null> {
  const [orderRow] = await executor
    .select({
      id: order.id,
      renterId: order.renterId,
      createdAt: order.createdAt,
      capturedTotal: order.capturedTotal,
      promoDiscount: order.promoDiscount,
      renterName: user.name,
      renterEmail: user.email,
    })
    .from(order)
    .innerJoin(user, eq(order.renterId, user.id))
    .where(eq(order.id, orderId));
  if (!orderRow) return null;

  const lineRows = await executor
    .select({
      id: orderLine.id,
      itemId: orderLine.itemId,
      itemName: item.name,
      itemSlug: item.slug,
      storeId: orderLine.storeId,
      storeName: store.name,
      storeSlug: store.slug,
      status: orderLine.status,
      qty: orderLine.qty,
      period: orderLine.period,
      cancelReason: orderLine.cancelReason,
      disputeWindowEndsAt: orderLine.disputeWindowEndsAt,
      cancellationPolicyId: orderLine.cancellationPolicyId,
      rentSubtotal: orderLine.rentSubtotal,
      renterFee: orderLine.renterFee,
      depositTotal: orderLine.depositTotal,
      deliveryFee: orderLine.deliveryFee,
      capturedTotal: orderLine.capturedTotal,
      settledAt: orderLine.settledAt,
    })
    .from(orderLine)
    .innerJoin(item, eq(orderLine.itemId, item.id))
    .innerJoin(store, eq(orderLine.storeId, store.id))
    .where(eq(orderLine.orderId, orderRow.id));

  const lineIds = lineRows.map((row) => row.id);
  const historyRows =
    lineIds.length === 0
      ? []
      : await executor
          .select({
            orderLineId: orderLineStatusHistory.orderLineId,
            fromStatus: orderLineStatusHistory.fromStatus,
            toStatus: orderLineStatusHistory.toStatus,
            reason: orderLineStatusHistory.reason,
            createdAt: orderLineStatusHistory.createdAt,
          })
          .from(orderLineStatusHistory)
          .where(inArray(orderLineStatusHistory.orderLineId, lineIds))
          .orderBy(orderLineStatusHistory.createdAt);

  const historyByLine = new Map<string, OrderLineStatusHistoryEntry[]>();
  for (const row of historyRows) {
    const list = historyByLine.get(row.orderLineId) ?? [];
    list.push({ fromStatus: row.fromStatus, toStatus: row.toStatus, reason: row.reason, createdAt: row.createdAt });
    historyByLine.set(row.orderLineId, list);
  }

  const lines: OrderLineWithDetail[] = lineRows.map((row) => ({
    ...row,
    period: fromRangeLiteral(row.period),
    statusHistory: historyByLine.get(row.id) ?? [],
  }));

  return {
    id: orderRow.id,
    renterId: orderRow.renterId,
    renterName: orderRow.renterName,
    renterEmail: orderRow.renterEmail,
    createdAt: orderRow.createdAt,
    capturedTotal: orderRow.capturedTotal,
    promoDiscount: orderRow.promoDiscount,
    aggregateStatus: deriveOrderStatus(lines.map((line) => line.status)),
    lines,
  };
}

export type AdminOrderSummary = OrderSummary & { renterName: string; storeNames: string[] };

/**
 * `(admin)/orders` — every order, optionally filtered by aggregate status / date / store.
 *
 * Status lives on `order_line`, so "orders in status X" means "aggregate status X" —
 * derived the same way `listOrdersForRenter` derives it, just without the `renterId` scope.
 * Filtering happens in memory after the page is assembled (same trade-off `listOrdersForRenter`
 * already makes): at this project's scale that is simpler and cheaper to keep correct than a
 * SQL-side aggregate-status filter would be, and it reuses `deriveOrderStatus` verbatim
 * rather than re-deriving the priority order in SQL.
 */
export async function listOrdersForAdmin(
  executor: Executor,
  input: {
    status?: OrderLineStatus;
    storeId?: string;
    from?: Date;
    to?: Date;
    cursor?: string;
    limit?: number;
  } = {},
): Promise<{ orders: AdminOrderSummary[]; nextCursor: string | null }> {
  const limit = input.limit ?? 30;

  const conditions = [];
  if (input.from) conditions.push(gte(order.createdAt, input.from));
  if (input.to) conditions.push(lte(order.createdAt, input.to));
  if (input.cursor) conditions.push(lt(order.createdAt, new Date(Number(input.cursor))));

  // Store filter narrows to orders that have AT LEAST ONE line from that store — an admin
  // investigating a vendor wants every order touching them, not just single-store orders.
  const orderIdsForStore = input.storeId
    ? executor
        .selectDistinct({ orderId: orderLine.orderId })
        .from(orderLine)
        .where(eq(orderLine.storeId, input.storeId))
    : null;
  if (orderIdsForStore) conditions.push(inArray(order.id, orderIdsForStore));

  const orderRows = await executor
    .select()
    .from(order)
    .where(conditions.length > 0 ? and(...conditions) : undefined)
    .orderBy(desc(order.createdAt))
    .limit(input.status ? 500 : limit + 1); // status filter narrows AFTER the fetch — grab a wider page

  const candidateIds = orderRows.map((row) => row.id);
  if (candidateIds.length === 0) return { orders: [], nextCursor: null };

  const lineRows = await executor
    .select({
      orderId: orderLine.orderId,
      status: orderLine.status,
      itemName: item.name,
      storeName: store.name,
    })
    .from(orderLine)
    .innerJoin(item, eq(orderLine.itemId, item.id))
    .innerJoin(store, eq(orderLine.storeId, store.id))
    .where(inArray(orderLine.orderId, candidateIds));

  const linesByOrder = new Map<string, { status: OrderLineStatus; itemName: string; storeName: string }[]>();
  for (const row of lineRows) {
    const list = linesByOrder.get(row.orderId) ?? [];
    list.push(row);
    linesByOrder.set(row.orderId, list);
  }

  const renterIds = [...new Set(orderRows.map((row) => row.renterId))];
  const renterRows = await executor
    .select({ id: user.id, name: user.name })
    .from(user)
    .where(inArray(user.id, renterIds));
  const renterNameById = new Map(renterRows.map((row) => [row.id, row.name]));

  let assembled: AdminOrderSummary[] = orderRows.map((row) => {
    const lines = linesByOrder.get(row.id) ?? [];
    return {
      id: row.id,
      createdAt: row.createdAt,
      capturedTotal: row.capturedTotal,
      aggregateStatus: deriveOrderStatus(lines.map((line) => line.status)),
      itemCount: lines.length,
      firstItemName: lines[0]?.itemName ?? "",
      renterName: renterNameById.get(row.renterId) ?? "",
      storeNames: [...new Set(lines.map((line) => line.storeName))],
    };
  });

  if (input.status) assembled = assembled.filter((o) => o.aggregateStatus === input.status);

  const page = assembled.slice(0, limit);
  const nextCursor =
    !input.status && orderRows.length > limit
      ? page[page.length - 1]?.createdAt.getTime().toString() ?? null
      : null;

  return { orders: page, nextCursor };
}

export type OrderStatusCounts = Partial<Record<OrderLineStatus, number>>;

/** `(admin)/dashboard` — how many order lines sit in each non-terminal status right now. */
export async function countOrderLinesByStatus(executor: Executor): Promise<OrderStatusCounts> {
  const rows = await executor
    .select({ status: orderLine.status, total: sql<number>`count(*)::int` })
    .from(orderLine)
    .where(sql`${orderLine.status} NOT IN ('completed', 'cancelled', 'declined')`)
    .groupBy(orderLine.status);

  return Object.fromEntries(rows.map((row) => [row.status, row.total]));
}

export type GmvSummary = { allTime: Rupiah; last30Days: Rupiah; orderCount: number };

/**
 * A DELIBERATELY rough GMV figure for the dashboard — `SUM(order.captured_total)` across
 * every order ever placed, cancelled or not. A true GMV (completed orders only, net of
 * refunds) belongs to the financial reporting this bucket explicitly excludes; this is a
 * glance number, not a ledger reconciliation.
 */
export async function getGmvSummary(executor: Executor, now: Date = new Date()): Promise<GmvSummary> {
  const thirtyDaysAgo = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000);

  const [allTimeRow] = await executor
    .select({
      total: sql<string>`COALESCE(SUM(${order.capturedTotal}), 0)::text`,
      count: sql<number>`count(*)::int`,
    })
    .from(order);
  const [recentRow] = await executor
    .select({ total: sql<string>`COALESCE(SUM(${order.capturedTotal}), 0)::text` })
    .from(order)
    .where(gte(order.createdAt, thirtyDaysAgo));

  return {
    allTime: BigInt(allTimeRow?.total ?? "0"),
    last30Days: BigInt(recentRow?.total ?? "0"),
    orderCount: allTimeRow?.count ?? 0,
  };
}
