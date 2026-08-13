import { and, desc, eq, inArray, sql } from "drizzle-orm";
import type { PgColumn, PgTable } from "drizzle-orm/pg-core";
import { db } from "@/db/client";
import {
  user,
  session,
  oauthAccount,
  phoneVerification,
  emailVerification,
  identification,
  kycRequest,
  userAddress,
  userBan,
  userBankInfo,
  deviceToken,
} from "@/db/schema/identity";
import {
  store,
  category,
  subcategory,
  unit,
  cancellationPolicy,
  cancellationPolicyTier,
  item,
  itemImage,
  itemRentalPrice,
} from "@/db/schema/catalog";
import { reservation } from "@/db/schema/availability";
import { promoCode, promoCodeCategory, promoCodeStore, promoCodeUsage } from "@/db/schema/promo";
import { ledgerAccount, ledgerEntry, ledgerTransaction } from "@/db/schema/ledger";
import { cart, cartLine } from "@/db/schema/cart";
import { order, orderLine, orderLineStatusHistory } from "@/db/schema/order";
import { paymentIntent, webhookEvent, debtClaim } from "@/db/schema/payment";
import { shipment, shipmentStatusHistory } from "@/db/schema/delivery";
import { notification, notificationDispatch } from "@/db/schema/notification";
import {
  dispute,
  disputeMessage,
  disputeStatusHistory,
  depositSettlement,
  review,
  reviewedUser,
} from "@/db/schema/dispute";
import { auditLog } from "@/db/schema/admin";
import { withdrawalHistory, withdrawalRequest } from "@/db/schema/withdrawal";
import { postLedgerTransaction, renterSpendableBalance } from "@/modules/ledger/service";
import { toRangeLiteral, type Period } from "@/modules/availability/period";
import { blockSlot, getAvailableQty } from "@/modules/availability/service";
import { addCartLine } from "@/modules/cart/service";
import {
  createItem as catalogCreateItem,
  addItemImage as catalogAddItemImage,
  addRentalPriceTier as catalogAddRentalPriceTier,
  publishItem as catalogPublishItem,
} from "@/modules/catalog/service";
import {
  checkout,
  confirmOrder,
  declineOrder,
  doTransitionOrderLine,
  inspectAndFinish,
  outForDelivery,
  type CheckoutResult,
} from "@/modules/order/service";
import type { OrderLineStatus } from "@/modules/order/policy";
import { settleOrderLine, type SettlementResult } from "@/modules/order/settlement";
import {
  decideReschedule,
  expireRescheduleRequests,
  requestReschedule,
  type DecideRescheduleResult,
  type RequestRescheduleResult,
} from "@/modules/order/reschedule";
import { handlePaymentSucceededWebhook } from "@/modules/payment/service";
import {
  addDisputeMessage,
  openDispute,
  resolveDispute,
  withdrawDispute,
  type OpenDisputeResult,
  type ResolveDisputeResult,
} from "@/modules/dispute/service";
import { createReview, createUserReview } from "@/modules/dispute/review";
import {
  adminReviewKyc,
  requestEmailVerification,
  requestPhoneOtp,
  submitIdentification,
  verifyEmail,
  verifyPhoneOtp,
} from "@/modules/identity/service";
import { sendNotification } from "@/modules/notification/service";
import {
  dispatchWithdrawal,
  failWithdrawal,
  markWithdrawalPaid,
  requestWithdrawal,
} from "@/modules/withdrawal/service";

/**
 * Tracks every row a test creates so it can be removed afterwards in child -> parent
 * order. Integration tests share one database, so anything left behind leaks into the
 * next run's counts and makes failures hard to attribute.
 */
export class Fixtures {
  private readonly ids = {
    reservation: [] as string[],
    itemRentalPrice: [] as string[],
    item: [] as string[],
    cancellationPolicy: [] as string[],
    unit: [] as string[],
    subcategory: [] as string[],
    category: [] as string[],
    store: [] as string[],
    user: [] as string[],
    promoCodeUsage: [] as string[],
    promoCode: [] as string[],
    ledgerEntry: [] as string[],
    ledgerTransaction: [] as string[],
    ledgerAccount: [] as string[],
    cart: [] as string[],
    userAddress: [] as string[],
    order: [] as string[],
    webhookEvent: [] as string[],
    debtClaim: [] as string[],
  };

  private readonly tag: string;

  constructor(namespace = "fixture") {
    const safeNamespace = namespace.replace(/[^a-zA-Z0-9-]/g, "-").slice(0, 48) || "fixture";
    this.tag = `${safeNamespace}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  }

  private unique(prefix: string): string {
    return `${prefix}-${this.tag}-${Math.random().toString(36).slice(2, 6)}`;
  }

  /** For a user created outside this class (e.g. a real `/api/auth/sign-up/email` call, needed for a live browser session) — resolves the id and tracks it for cleanup, same reasoning as `findItemIdByName`. */
  async findUserIdByEmail(email: string): Promise<string> {
    const [row] = await db.select({ id: user.id }).from(user).where(eq(user.email, email));
    if (!row) throw new Error(`Fixture user with email ${email} was not found.`);
    this.ids.user.push(row.id);
    return row.id;
  }

  async getUserEmailFor(userId: string): Promise<string> {
    const [row] = await db.select({ email: user.email }).from(user).where(eq(user.id, userId));
    if (!row) throw new Error(`Fixture user ${userId} was not found.`);
    return row.email;
  }

  async createUser(role: "user" | "admin" = "user"): Promise<string> {
    const [row] = await db
      .insert(user)
      .values({ name: `Fixture ${role}`, email: `${this.unique(role)}@renthub.local`, role })
      .returning({ id: user.id });
    this.ids.user.push(row.id);
    return row.id;
  }

  /** A published item with `quantity` slots, plus the taxonomy rows it needs. */
  async createItem(
    options: {
      name?: string;
      description?: string;
      storeName?: string;
      storeDescription?: string;
      storeCity?: string;
      storeProvince?: string;
      storeLatitude?: number;
      storeLongitude?: number;
      categoryName?: string;
      quantity?: number;
      deposit?: bigint;
      weightKg?: number;
      volumeM3?: number;
      storeId?: string;
      bookingType?: "instant" | "standard" | "delay";
      /** One flat-rate tier covering `minDurationHours..maxDurationHours`, so cart tests can price a line. */
      rentalPriceTier?: { minDurationHours: number; maxDurationHours?: number; pricePerUnit: bigint };
      rentalPriceTiers?: {
        minDurationHours: number;
        maxDurationHours?: number;
        billingUnitHours?: number;
        pricePerUnit: bigint;
      }[];
      cancellationPolicyTiers?: { minHoursBeforeStart: number; refundPercent: number }[];
      imageUrls?: string[];
    } = {},
  ): Promise<string> {
    let storeId = options.storeId;
    if (!storeId) {
      const ownerId = await this.createUser();
      const [storeRow] = await db
        .insert(store)
        .values({
          ownerId,
          name: options.storeName ?? "Fixture Store",
          slug: this.unique("store"),
          description: options.storeDescription,
          city: options.storeCity ?? "Jakarta",
          province: options.storeProvince ?? "DKI Jakarta",
          latitude: options.storeLatitude,
          longitude: options.storeLongitude,
        })
        .returning({ id: store.id });
      this.ids.store.push(storeRow.id);
      storeId = storeRow.id;
    }

    const [categoryRow] = await db
      .insert(category)
      .values({ name: options.categoryName ?? "Fixture Category", slug: this.unique("cat") })
      .returning({ id: category.id });
    this.ids.category.push(categoryRow.id);

    const [subcategoryRow] = await db
      .insert(subcategory)
      .values({ categoryId: categoryRow.id, name: "Fixture Sub", slug: this.unique("sub") })
      .returning({ id: subcategory.id });
    this.ids.subcategory.push(subcategoryRow.id);

    const [unitRow] = await db
      .insert(unit)
      .values({ name: this.unique("unit") })
      .returning({ id: unit.id });
    this.ids.unit.push(unitRow.id);

    const [policyRow] = await db
      .insert(cancellationPolicy)
      .values({ name: "Fixture Policy", type: "immediate_7_days" })
      .returning({ id: cancellationPolicy.id });
    this.ids.cancellationPolicy.push(policyRow.id);

    const [itemRow] = await db
      .insert(item)
      .values({
        storeId,
        subcategoryId: subcategoryRow.id,
        unitId: unitRow.id,
        cancellationPolicyId: policyRow.id,
        name: options.name ?? "Fixture Item",
        slug: this.unique("item"),
        description: options.description,
        quantity: options.quantity ?? 1,
        deposit: options.deposit ?? 0n,
        weightKg: options.weightKg ?? 1,
        volumeM3: options.volumeM3 ?? 0.01,
        bookingType: options.bookingType ?? "standard",
        isPublished: true,
      })
      .returning({ id: item.id });
    this.ids.item.push(itemRow.id);

    const rentalPriceTiers: {
      minDurationHours: number;
      maxDurationHours?: number;
      billingUnitHours?: number;
      pricePerUnit: bigint;
    }[] = options.rentalPriceTiers ?? (options.rentalPriceTier ? [options.rentalPriceTier] : []);
    if (rentalPriceTiers.length > 0) {
      await db.insert(itemRentalPrice).values(
        rentalPriceTiers.map((tier) => ({
          itemId: itemRow.id,
          minDurationHours: tier.minDurationHours,
          maxDurationHours: tier.maxDurationHours,
          billingUnitHours: tier.billingUnitHours ?? 24,
          pricePerUnit: tier.pricePerUnit,
        })),
      );
    }

    if (options.cancellationPolicyTiers && options.cancellationPolicyTiers.length > 0) {
      await db.insert(cancellationPolicyTier).values(
        options.cancellationPolicyTiers.map((tier) => ({
          policyId: policyRow.id,
          minHoursBeforeStart: tier.minHoursBeforeStart,
          refundPercent: tier.refundPercent,
        })),
      );
    }

    if (options.imageUrls && options.imageUrls.length > 0) {
      await db.insert(itemImage).values(
        options.imageUrls.map((url, sortOrder) => ({ itemId: itemRow.id, url, sortOrder })),
      );
    }

    return itemRow.id;
  }

  /** A second item in the SAME store — useful for combine-delivery fixtures. */
  async createItemInStore(
    storeId: string,
    options: Omit<Parameters<Fixtures["createItem"]>[0], "storeId"> = {},
  ): Promise<string> {
    return this.createItem({ ...options, storeId });
  }

  /** For an item created through the BROWSER (a wizard-driven test), not this class — the id is otherwise invisible to the test, and untracked it would survive `cleanup()` and orphan a later FK delete. */
  async findItemIdByName(storeId: string, name: string): Promise<string> {
    const [row] = await db.select({ id: item.id }).from(item).where(and(eq(item.storeId, storeId), eq(item.name, name)));
    if (!row) throw new Error(`Fixture item "${name}" in store ${storeId} was not found.`);
    this.ids.item.push(row.id);
    return row.id;
  }

  async getItemRouteData(itemId: string): Promise<{
    itemId: string;
    itemSlug: string;
    itemName: string;
    categorySlug: string;
    categoryName: string;
    storeId: string;
    storeSlug: string;
    storeName: string;
  }> {
    const [row] = await db
      .select({
        itemId: item.id,
        itemSlug: item.slug,
        itemName: item.name,
        categorySlug: category.slug,
        categoryName: category.name,
        storeId: store.id,
        storeSlug: store.slug,
        storeName: store.name,
      })
      .from(item)
      .innerJoin(store, eq(item.storeId, store.id))
      .innerJoin(subcategory, eq(item.subcategoryId, subcategory.id))
      .innerJoin(category, eq(subcategory.categoryId, category.id))
      .where(eq(item.id, itemId));

    if (!row) throw new Error(`Fixture item ${itemId} was not found.`);
    return row;
  }

  async getStoreRouteData(ownerId: string): Promise<{ storeId: string; storeSlug: string; storeName: string }> {
    const [row] = await db
      .select({ storeId: store.id, storeSlug: store.slug, storeName: store.name })
      .from(store)
      .where(eq(store.ownerId, ownerId));

    if (!row) throw new Error(`Fixture store for owner ${ownerId} was not found.`);
    return row;
  }

  async setItemPublished(itemId: string, isPublished: boolean): Promise<void> {
    await db.update(item).set({ isPublished, updatedAt: new Date() }).where(eq(item.id, itemId));
  }

  /**
   * For simulating a weight change AFTER a cart line already exists (e.g. a vendor listing
   * correction) — `addCartLine` validates capacity against the fleet at add time, so a
   * genuinely over-capacity item can no longer reach checkout at all (Task 7 fix). Dispatch's
   * own independent fleet re-selection is still exercisable this way, on real weight, not a
   * bypassed one.
   */
  async setItemWeight(itemId: string, weightKg: number): Promise<void> {
    await db.update(item).set({ weightKg, updatedAt: new Date() }).where(eq(item.id, itemId));
  }

  async setStoreActive(storeId: string, isActive: boolean): Promise<void> {
    await db.update(store).set({ isActive, updatedAt: new Date() }).where(eq(store.id, storeId));
  }

  async createUserAddress(userId: string): Promise<string> {
    const [row] = await db
      .insert(userAddress)
      .values({
        userId,
        label: "Rumah",
        fullAddress: `Jl. Fixture No. ${this.unique("addr")}`,
        city: "Jakarta",
        province: "DKI Jakarta",
        postalCode: "12345",
      })
      .returning({ id: userAddress.id });
    this.ids.userAddress.push(row.id);
    return row.id;
  }

  /** A payout destination for withdrawal tests. Cleaned up by the `user_bank_info` sweep. */
  async createBankInfo(userId: string): Promise<string> {
    const [row] = await db
      .insert(userBankInfo)
      .values({
        userId,
        bankName: "Bank Fixture",
        accountNumber: this.unique("acc"),
        accountHolderName: "Fixture Holder",
      })
      .returning({ id: userBankInfo.id });
    return row.id;
  }

  async createCart(renterId: string): Promise<string> {
    const [row] = await db.insert(cart).values({ renterId }).returning({ id: cart.id });
    this.ids.cart.push(row.id);
    return row.id;
  }

  /** Build a cart through the same domain service the renter action uses. */
  async addCartLineForUser(input: {
    renterId: string;
    itemId: string;
    period: Period;
    qty?: number;
    destinationAddressId?: string;
    fleetId?: string;
  }): Promise<{ cartId: string; cartLineId: string; deliveryGroupId: string; combineNote: string | null }> {
    const [existingCart] = await db
      .select({ id: cart.id })
      .from(cart)
      .where(and(eq(cart.renterId, input.renterId), eq(cart.status, "active")))
      .limit(1);
    const cartId = existingCart?.id ?? (await this.createCart(input.renterId));
    this.trackCart(cartId);

    const [address] = input.destinationAddressId
      ? [{ id: input.destinationAddressId }]
      : await db
          .select({ id: userAddress.id })
          .from(userAddress)
          .where(eq(userAddress.userId, input.renterId))
          .orderBy(userAddress.isDefault)
          .limit(1);
    if (!address) throw new Error(`Fixture renter ${input.renterId} has no delivery address.`);

    const result = await addCartLine(db, {
      userId: input.renterId,
      cartId,
      itemId: input.itemId,
      qty: input.qty ?? 1,
      period: input.period,
      destinationAddressId: address.id,
      fleetId: input.fleetId,
    });

    return {
      cartId,
      cartLineId: result.cartLineId,
      deliveryGroupId: result.deliveryGroupId,
      combineNote: result.combineNote ? result.combineNote.reasons.join(", ") : null,
    };
  }

  /**
   * Self-pickup line: `deliveryGroupId: null` (schema comment on `cartLine.deliveryGroupId`
   * — "Null = self-pickup, no delivery group"). `addCartLine` (the real service, used by
   * `addCartLineForUser` above) always requires a `destinationAddressId` and always
   * creates/joins a delivery group, so it has no path that produces this — confirmed by
   * `vendor-ops.test.ts`'s own `leaveStore` unit tests, which resort to a raw
   * `db.update(orderLine).set({ status: "waitingForPickup" })` because "the current cart
   * model always attaches a delivery group... so waitingForPickup is not reachable through
   * confirmOrder yet." This fixture is the "genuine" alternative for E2E: insert the
   * ungrouped line directly (the one thing no service function can do), then let checkout
   * and `confirmOrder` run for real — `confirmOrder`'s `line.deliveryGroupRef ? ... :
   * "waitingForPickup"` branch (order/service.ts) is exercised by actual application code,
   * not bypassed.
   */
  async addSelfPickupCartLineForUser(input: {
    renterId: string;
    itemId: string;
    period: Period;
    qty?: number;
  }): Promise<{ cartId: string; cartLineId: string }> {
    const [existingCart] = await db
      .select({ id: cart.id })
      .from(cart)
      .where(and(eq(cart.renterId, input.renterId), eq(cart.status, "active")))
      .limit(1);
    const cartId = existingCart?.id ?? (await this.createCart(input.renterId));
    this.trackCart(cartId);

    const [row] = await db
      .insert(cartLine)
      .values({
        cartId,
        itemId: input.itemId,
        deliveryGroupId: null,
        qty: input.qty ?? 1,
        period: toRangeLiteral(input.period),
      })
      .returning({ id: cartLine.id });

    return { cartId, cartLineId: row.id };
  }

  async checkoutCartForUser(input: { cartId: string; renterId: string }): Promise<CheckoutResult> {
    const result = await checkout(db, input);
    this.trackOrder(result.orderId);
    return result;
  }

  async trackActiveCartForUser(renterId: string): Promise<string | null> {
    const [row] = await db
      .select({ id: cart.id })
      .from(cart)
      .where(and(eq(cart.renterId, renterId), eq(cart.status, "active")))
      .limit(1);
    if (row) this.trackCart(row.id);
    return row?.id ?? null;
  }

  async createPromoCode(
    options: {
      code?: string;
      quota?: number | null;
      perUserLimit?: number | null;
      value?: bigint;
      type?: "percent" | "fixed";
      scope?: "all" | "store" | "category" | "delivery";
      status?: "scheduled" | "active" | "expired" | "disabled";
      platformBornePercent?: number;
      minTransaction?: bigint;
      maxDiscount?: bigint | null;
      startsAt?: Date;
      endsAt?: Date;
      storeIds?: string[];
      categoryIds?: string[];
    } = {},
  ): Promise<string> {
    const [row] = await db
      .insert(promoCode)
      .values({
        code: options.code ?? this.unique("PROMO").toUpperCase(),
        type: options.type ?? "percent",
        scope: options.scope ?? "all",
        status: options.status ?? "active",
        value: options.value ?? 10n,
        maxDiscount: options.maxDiscount ?? null,
        quota: options.quota ?? null,
        perUserLimit: options.perUserLimit ?? null,
        platformBornePercent: options.platformBornePercent ?? 100,
        minTransaction: options.minTransaction ?? 0n,
        startsAt: options.startsAt ?? new Date(Date.now() - 86_400_000),
        endsAt: options.endsAt ?? new Date(Date.now() + 86_400_000),
      })
      .returning({ id: promoCode.id });
    this.ids.promoCode.push(row.id);

    if (options.storeIds && options.storeIds.length > 0) {
      await db.insert(promoCodeStore).values(
        options.storeIds.map((storeId) => ({ promoCodeId: row.id, storeId })),
      );
    }
    if (options.categoryIds && options.categoryIds.length > 0) {
      await db.insert(promoCodeCategory).values(
        options.categoryIds.map((categoryId) => ({ promoCodeId: row.id, categoryId })),
      );
    }
    return row.id;
  }

  async getPromoCodeData(promoCodeId: string): Promise<{ id: string; code: string }> {
    const [row] = await db
      .select({ id: promoCode.id, code: promoCode.code })
      .from(promoCode)
      .where(eq(promoCode.id, promoCodeId));
    if (!row) throw new Error(`Fixture promo ${promoCodeId} was not found.`);
    return row;
  }

  async setPromoEndsAt(promoCodeId: string, endsAt: Date): Promise<void> {
    await db.update(promoCode).set({ endsAt }).where(eq(promoCode.id, promoCodeId));
  }

  async createPromoUsage(input: {
    promoCodeId: string;
    userId: string;
    state?: "reserved" | "consumed" | "voided";
  }): Promise<string> {
    const [row] = await db
      .insert(promoCodeUsage)
      .values({
        promoCodeId: input.promoCodeId,
        userId: input.userId,
        state: input.state ?? "reserved",
        discountAmount: 1n,
        platformBorneAmount: 1n,
      })
      .returning({ id: promoCodeUsage.id });
    this.ids.promoCodeUsage.push(row.id);
    return row.id;
  }

  /**
   * The most recent intent for this order. An order can carry more than one over its
   * lifetime (checkout, then a reschedule top-up, ...) — without an explicit order, Postgres
   * is free to return either, and a test can end up "paying" an already-`succeeded` intent
   * (a silent no-op the dev simulator still reports as success) instead of the live one.
   */
  async getPaymentIntentForOrder(orderId: string): Promise<{ id: string; state: string; amount: bigint }> {
    const [row] = await db
      .select({ id: paymentIntent.id, state: paymentIntent.state, amount: paymentIntent.amount })
      .from(paymentIntent)
      .where(eq(paymentIntent.orderId, orderId))
      .orderBy(desc(paymentIntent.createdAt))
      .limit(1);
    if (!row) throw new Error(`Fixture order ${orderId} has no payment intent.`);
    return row;
  }

  async setPaymentIntentState(
    paymentIntentId: string,
    state: "pending" | "awaiting_gateway" | "succeeded" | "failed" | "cancelled" | "expired",
  ): Promise<void> {
    await db.update(paymentIntent).set({ state, updatedAt: new Date() }).where(eq(paymentIntent.id, paymentIntentId));
  }

  async createLedgerAccount(
    kind: (typeof ledgerAccount.kind)["enumValues"][number],
    scopeId?: string,
  ): Promise<string> {
    const [row] = await db
      .insert(ledgerAccount)
      .values({ kind, scopeId: scopeId ?? this.unique("scope") })
      .returning({ id: ledgerAccount.id });
    this.ids.ledgerAccount.push(row.id);
    return row.id;
  }

  async createLedgerTransaction(
    kind: (typeof ledgerTransaction.kind)["enumValues"][number],
  ): Promise<string> {
    const [row] = await db
      .insert(ledgerTransaction)
      .values({ kind })
      .returning({ id: ledgerTransaction.id });
    this.ids.ledgerTransaction.push(row.id);
    return row.id;
  }

  trackReservation(id: string): void {
    this.ids.reservation.push(id);
  }

  trackPromoCode(id: string): void {
    this.ids.promoCode.push(id);
  }

  trackLedgerTransaction(id: string): void {
    this.ids.ledgerTransaction.push(id);
  }

  trackPromoUsage(id: string): void {
    this.ids.promoCodeUsage.push(id);
  }

  /**
   * Register a row created directly through a module's service (e.g.
   * `identityService.signUp`, `catalogService.createStore`) rather than through a
   * `Fixtures.create*` helper, so `cleanup()` still knows to remove it. Tracking is
   * purely bookkeeping — it never changes what a test calls or asserts.
   */
  trackUser(id: string): void {
    this.ids.user.push(id);
  }

  trackStore(id: string): void {
    this.ids.store.push(id);
  }

  trackCategory(id: string): void {
    this.ids.category.push(id);
  }

  trackSubcategory(id: string): void {
    this.ids.subcategory.push(id);
  }

  trackUnit(id: string): void {
    this.ids.unit.push(id);
  }

  trackCancellationPolicy(id: string): void {
    this.ids.cancellationPolicy.push(id);
  }

  trackItem(id: string): void {
    this.ids.item.push(id);
  }

  trackCart(id: string): void {
    this.ids.cart.push(id);
  }

  trackOrder(id: string): void {
    this.ids.order.push(id);
  }

  trackWebhookEvent(providerEventId: string): void {
    this.ids.webhookEvent.push(providerEventId);
  }

  /** Give a renter spendable Platform Balance. Sign convention: see modules/ledger/service. */
  async creditBalance(userId: string, amount: bigint): Promise<void> {
    await db.transaction(async (tx) => {
      const id = await postLedgerTransaction(tx, {
        kind: "adjustment",
        description: "fixture: seed balance",
        entries: [
          { kind: "platform_cash", scopeId: null, amount },
          { kind: "renter_balance", scopeId: userId, amount: -amount },
        ],
      });
      if (id) this.ids.ledgerTransaction.push(id);
    });
  }

  /**
   * Give a STORE withdrawable money, without driving a real line through settlement.
   * Same sign convention as `creditBalance` (decision record 0001: liability accounts are
   * negative for what the platform owes).
   */
  async creditVendorAvailable(storeId: string, amount: bigint): Promise<void> {
    await db.transaction(async (tx) => {
      const id = await postLedgerTransaction(tx, {
        kind: "adjustment",
        description: "fixture: seed vendor available",
        entries: [
          { kind: "platform_cash", scopeId: null, amount },
          { kind: "vendor_available", scopeId: storeId, amount: -amount },
        ],
      });
      if (id) this.ids.ledgerTransaction.push(id);
    });
  }

  /**
   * Seed an outstanding debt for review E1's scenarios.
   *
   * A `debt_claim` is the materialisation of a balance that is ALREADY negative, so the
   * matching ledger entries are seeded too. Creating the row on its own produces an
   * incoherent state where settling the debt would credit the renter money they never
   * owed.
   */
  async createDebtClaim(userId: string, amount: bigint): Promise<string> {
    await db.transaction(async (tx) => {
      const id = await postLedgerTransaction(tx, {
        kind: "adjustment",
        description: "fixture: seed negative balance",
        entries: [
          { kind: "platform_cash", scopeId: null, amount: -amount },
          { kind: "renter_balance", scopeId: userId, amount },
        ],
      });
      if (id) this.ids.ledgerTransaction.push(id);
    });

    const [row] = await db
      .insert(debtClaim)
      .values({ userId, amount, state: "outstanding" })
      .returning({ id: debtClaim.id });
    this.ids.debtClaim.push(row.id);
    return row.id;
  }

  trackUserAddress(id: string): void {
    this.ids.userAddress.push(id);
  }

  // ---------------------------------------------------------------------------
  // Order lifecycle (Task 4 — ORDER-*)
  //
  // These call the SAME service functions the vendor UI and payment webhook use — the
  // fixture's job is only to skip the HTTP/browser round trip for preconditions a test
  // isn't exercising itself. `outForDelivery -> renting` has no direct vendor action (it is
  // courier-driven in production); `doTransitionOrderLine` is the documented way to
  // simulate that hop, exactly as `modules/order/vendor-ops.test.ts` does.
  // ---------------------------------------------------------------------------

  async getStoreOwnerId(storeId: string): Promise<string> {
    const [row] = await db.select({ ownerId: store.ownerId }).from(store).where(eq(store.id, storeId));
    if (!row) throw new Error(`Fixture store ${storeId} was not found.`);
    return row.ownerId;
  }

  /**
   * `checkout()` creates fresh `order_line` rows — their ids are NOT the `cart_line` ids
   * `addCartLineForUser` returned. `itemId` disambiguates a multi-line order; omitted, this
   * is the order's only line.
   */
  async getOrderLineId(orderId: string, itemId?: string): Promise<string> {
    const [row] = await db
      .select({ id: orderLine.id })
      .from(orderLine)
      .where(itemId ? and(eq(orderLine.orderId, orderId), eq(orderLine.itemId, itemId)) : eq(orderLine.orderId, orderId))
      .limit(1);
    if (!row) throw new Error(`Fixture order line not found for order ${orderId}${itemId ? ` / item ${itemId}` : ""}.`);
    return row.id;
  }

  /** Pays a checkout's payment intent, moving every `awaitingPayment` line to `awaitingConfirmation`. */
  async payOrderCheckout(input: { paymentIntentId: string; now?: Date }): Promise<void> {
    const providerEventId = this.unique("webhook-payment-success");
    this.trackWebhookEvent(providerEventId);
    await handlePaymentSucceededWebhook(db, {
      provider: "mock",
      providerEventId,
      paymentIntentId: input.paymentIntentId,
      now: input.now,
    });
  }

  async confirmOrderLine(input: { orderLineId: string; vendorUserId: string }): Promise<void> {
    await confirmOrder(db, input);
  }

  async declineOrderLine(input: { orderLineId: string; vendorUserId: string; now?: Date }): Promise<bigint> {
    return declineOrder(db, input);
  }

  async dispatchOrderLine(input: { orderLineId: string; vendorUserId: string }): Promise<void> {
    await outForDelivery(db, input);
  }

  /** Simulates the courier confirming delivery — see the class comment above. */
  async markOrderLineRenting(orderLineId: string): Promise<void> {
    await db.transaction((tx) =>
      doTransitionOrderLine(tx, { orderLineId, from: "outForDelivery", to: "renting", reason: "e2e_fixture" }),
    );
  }

  async inspectAndFinishOrderLine(input: {
    orderLineId: string;
    vendorUserId: string;
    now?: Date;
  }): Promise<{ disputeWindowEndsAt: Date }> {
    return inspectAndFinish(db, input);
  }

  async settleOrderLineAt(orderLineId: string, now: Date): Promise<SettlementResult> {
    return settleOrderLine(db, { orderLineId, now });
  }

  /**
   * Drives a just-checked-out order through fulfillment up to (and including) `to`, stopping
   * early so a test can exercise the UI from exactly that status. Every cart line built by
   * `addCartLineForUser` gets a delivery group (an address is always supplied), so this
   * always takes the courier-delivery branch (`waitingForDelivery`), never self-pickup.
   *
   * Resolves the real `order_line` id itself (see `getOrderLineId`) — callers only ever have
   * the `cart_line` id checkout was built from, not the order line it produced.
   */
  async advanceOrderLine(input: {
    orderId: string;
    itemId?: string;
    paymentIntentId: string;
    vendorUserId: string;
    to: "awaitingConfirmation" | "waitingForDelivery" | "outForDelivery" | "renting" | "returned" | "completed";
    now?: Date;
  }): Promise<{ orderLineId: string; disputeWindowEndsAt?: Date }> {
    const orderLineId = await this.getOrderLineId(input.orderId, input.itemId);

    await this.payOrderCheckout({ paymentIntentId: input.paymentIntentId, now: input.now });
    if (input.to === "awaitingConfirmation") return { orderLineId };

    await this.confirmOrderLine({ orderLineId, vendorUserId: input.vendorUserId });
    if (input.to === "waitingForDelivery") return { orderLineId };

    await this.dispatchOrderLine({ orderLineId, vendorUserId: input.vendorUserId });
    if (input.to === "outForDelivery") return { orderLineId };

    await this.markOrderLineRenting(orderLineId);
    if (input.to === "renting") return { orderLineId };

    const { disputeWindowEndsAt } = await this.inspectAndFinishOrderLine({
      orderLineId,
      vendorUserId: input.vendorUserId,
      now: input.now,
    });
    if (input.to === "returned") return { orderLineId, disputeWindowEndsAt };

    await this.settleOrderLineAt(orderLineId, new Date(disputeWindowEndsAt.getTime() + 1_000));
    return { orderLineId, disputeWindowEndsAt };
  }

  async getOrderLineStatus(orderLineId: string): Promise<OrderLineStatus> {
    const [row] = await db.select({ status: orderLine.status }).from(orderLine).where(eq(orderLine.id, orderLineId));
    if (!row) throw new Error(`Fixture order line ${orderLineId} was not found.`);
    return row.status;
  }

  // ---------------------------------------------------------------------------
  // Disputes (Task 4 — ORDER-008/009)
  // ---------------------------------------------------------------------------

  async openDisputeFor(input: {
    orderLineId: string;
    openedByUserId: string;
    reason: string;
    claimAmount?: bigint;
    now?: Date;
  }): Promise<OpenDisputeResult> {
    return openDispute(db, input);
  }

  async addDisputeMessageFor(input: { disputeId: string; senderUserId: string; body: string }): Promise<string> {
    return addDisputeMessage(db, input);
  }

  async withdrawDisputeFor(input: { disputeId: string; userId: string; now?: Date }): Promise<void> {
    await withdrawDispute(db, input);
  }

  async resolveDisputeAsAdmin(input: {
    disputeId: string;
    adminId: string;
    awardToVendor?: bigint;
    awardToRenter?: bigint;
    note?: string;
    now?: Date;
  }): Promise<ResolveDisputeResult> {
    return resolveDispute(db, input);
  }

  // ---------------------------------------------------------------------------
  // Reschedule (Task 4 — ORDER-004/005/006/007)
  // ---------------------------------------------------------------------------

  async requestRescheduleFor(input: {
    orderLineId: string;
    renterId: string;
    kind: "reschedule" | "extend";
    newPeriod: Period;
    now?: Date;
  }): Promise<RequestRescheduleResult> {
    return requestReschedule(db, input);
  }

  async decideRescheduleAsVendor(input: {
    rescheduleRequestId: string;
    vendorUserId: string;
    approve: boolean;
    now?: Date;
  }): Promise<DecideRescheduleResult> {
    return decideReschedule(db, input);
  }

  /** Backdate `now` on `requestRescheduleFor` so `expiresAt` already precedes real time, then call this. */
  async expireRescheduleRequestsNow(): Promise<number> {
    return expireRescheduleRequests(db, {});
  }

  // ---------------------------------------------------------------------------
  // Reviews (Task 4 — ORDER-010)
  // ---------------------------------------------------------------------------

  async createReviewFor(input: {
    orderLineId: string;
    reviewerId: string;
    accuracy: number;
    function: number;
    communication: number;
    comment?: string;
    now?: Date;
  }): Promise<string> {
    return createReview(db, input);
  }

  async createUserReviewFor(input: {
    orderLineId: string;
    reviewerId: string;
    rating: number;
    comment?: string;
    now?: Date;
  }): Promise<string> {
    return createUserReview(db, input);
  }

  // ---------------------------------------------------------------------------
  // Identity verification (Task 4 — ACCOUNT-002/003/004)
  // ---------------------------------------------------------------------------

  async requestEmailVerificationFor(userId: string): Promise<{ token: string }> {
    const row = await requestEmailVerification(db, userId);
    return { token: row.token };
  }

  async verifyEmailWithToken(token: string): Promise<void> {
    await verifyEmail(db, token);
  }

  async requestPhoneOtpFor(userId: string, phone: string): Promise<{ otpCode: string }> {
    const row = await requestPhoneOtp(db, userId, phone);
    return { otpCode: row.otpCode };
  }

  async verifyPhoneWithOtp(userId: string, otpCode: string): Promise<void> {
    await verifyPhoneOtp(db, userId, otpCode);
  }

  async submitKycFor(
    userId: string,
    input: { type: "ktp" | "passport"; number: string; fullName: string; documentUrl: string },
  ): Promise<{ kycRequestId: string }> {
    const { kycRequest: row } = await submitIdentification(db, userId, input);
    return { kycRequestId: row.id };
  }

  async reviewKycAsAdmin(
    kycRequestId: string,
    adminId: string,
    decision: { approve: boolean; note?: string },
  ): Promise<"verified" | "rejected"> {
    return adminReviewKyc(db, kycRequestId, adminId, decision);
  }

  /** Most-recent-first, so a test that only ever submits one still gets it as `[0]`. */
  async listPendingKycFor(userId: string): Promise<{ id: string }[]> {
    return db
      .select({ id: kycRequest.id })
      .from(kycRequest)
      .where(and(eq(kycRequest.userId, userId), eq(kycRequest.status, "pending")))
      .orderBy(sql`${kycRequest.createdAt} desc`);
  }

  // ---------------------------------------------------------------------------
  // Withdrawals (Task 4 — ACCOUNT-006/008)
  // ---------------------------------------------------------------------------

  /** Zeroes a renter's spendable balance regardless of what earlier tests left behind. */
  async zeroOutRenterBalance(userId: string): Promise<void> {
    const current = await renterSpendableBalance(db, userId);
    if (current !== 0n) await this.creditBalance(userId, -current);
  }

  async getBankInfoFor(userId: string): Promise<{ id: string; bankName: string; accountNumber: string }> {
    const [row] = await db
      .select({ id: userBankInfo.id, bankName: userBankInfo.bankName, accountNumber: userBankInfo.accountNumber })
      .from(userBankInfo)
      .where(eq(userBankInfo.userId, userId))
      .limit(1);
    if (!row) throw new Error(`Fixture user ${userId} has no bank account.`);
    return row;
  }

  /** Most-recent-first. */
  async listWithdrawalsFor(userId: string): Promise<{ id: string; state: string }[]> {
    return db
      .select({ id: withdrawalRequest.id, state: withdrawalRequest.state })
      .from(withdrawalRequest)
      .where(eq(withdrawalRequest.requestedByUserId, userId))
      .orderBy(sql`${withdrawalRequest.createdAt} desc`);
  }

  async requestWithdrawalFor(input: {
    userId: string;
    amount: bigint;
    bankInfoId: string;
  }): Promise<{ withdrawalRequestId: string }> {
    const result = await requestWithdrawal(db, {
      scope: "renter",
      scopeId: input.userId,
      userId: input.userId,
      amount: input.amount,
      bankInfoId: input.bankInfoId,
    });
    return { withdrawalRequestId: result.withdrawalRequestId };
  }

  /** Advances a withdrawal past `pending` via the mock payout provider (dev/test default). */
  async dispatchWithdrawalNow(withdrawalRequestId: string): Promise<void> {
    await dispatchWithdrawal(db, withdrawalRequestId);
  }

  async markWithdrawalPaidNow(withdrawalRequestId: string): Promise<void> {
    await markWithdrawalPaid(db, { withdrawalRequestId });
  }

  async failWithdrawalNow(withdrawalRequestId: string, reason: string): Promise<void> {
    await failWithdrawal(db, { withdrawalRequestId, reason });
  }

  // ---------------------------------------------------------------------------
  // Notifications (Task 4 — ACCOUNT-009)
  // ---------------------------------------------------------------------------

  /** Inserts an in-app notification and returns its id (`sendNotification` itself does not). */
  async createNotificationFor(input: {
    recipientId: string;
    subject: string;
    message: string;
    entity?: { type: "order" | "order_line" | "withdrawal_renter" | "withdrawal_vendor"; id: string };
  }): Promise<{ id: string }> {
    await sendNotification(db, {
      recipientId: input.recipientId,
      category: "normal",
      subject: input.subject,
      message: input.message,
      dedupeKeyBase: this.unique("notify"),
      entity: input.entity,
    });
    const [row] = await db
      .select({ id: notification.id })
      .from(notification)
      .where(and(eq(notification.recipientId, input.recipientId), eq(notification.title, input.subject)))
      .orderBy(sql`${notification.createdAt} desc`)
      .limit(1);
    if (!row) throw new Error(`Fixture notification for ${input.recipientId} was not created.`);
    return { id: row.id };
  }

  // ---------------------------------------------------------------------------
  // Vendor catalog (Task 5 — VENDOR-001..008)
  //
  // Unlike `createItem` above (a raw insert that always publishes, for tests where the item
  // wizard itself isn't under test), these call the SAME `catalogService` functions the
  // wizard's own Server Actions call — needed wherever a test's precondition is a DRAFT
  // (unpublished) item, which `createItem` cannot produce.
  // ---------------------------------------------------------------------------

  /**
   * One category/subcategory/unit/cancellation-policy row, named uniquely, for a wizard test
   * to pick by visible label. Same shape `createItem` seeds internally, exposed standalone
   * so a test can drive `/vendor/items/new`'s dropdowns without also getting an item.
   */
  async createTaxonomy(): Promise<{
    categoryId: string;
    categoryName: string;
    subcategoryId: string;
    subcategoryName: string;
    unitId: string;
    unitName: string;
    policyId: string;
    policyName: string;
  }> {
    const categoryName = this.unique("Kategori");
    const [categoryRow] = await db
      .insert(category)
      .values({ name: categoryName, slug: this.unique("cat") })
      .returning({ id: category.id });
    this.ids.category.push(categoryRow.id);

    const subcategoryName = this.unique("Sub");
    const [subcategoryRow] = await db
      .insert(subcategory)
      .values({ categoryId: categoryRow.id, name: subcategoryName, slug: this.unique("sub") })
      .returning({ id: subcategory.id });
    this.ids.subcategory.push(subcategoryRow.id);

    const unitName = this.unique("Unit");
    const [unitRow] = await db.insert(unit).values({ name: unitName }).returning({ id: unit.id });
    this.ids.unit.push(unitRow.id);

    const policyName = this.unique("Policy");
    const [policyRow] = await db
      .insert(cancellationPolicy)
      .values({ name: policyName, type: "immediate_7_days" })
      .returning({ id: cancellationPolicy.id });
    this.ids.cancellationPolicy.push(policyRow.id);

    return {
      categoryId: categoryRow.id,
      categoryName,
      subcategoryId: subcategoryRow.id,
      subcategoryName,
      unitId: unitRow.id,
      unitName,
      policyId: policyRow.id,
      policyName,
    };
  }

  /** Draft (unpublished) item via `catalogService.createItem` — the wizard's own step-1 call. */
  async createDraftItem(input: {
    storeId: string;
    vendorUserId: string;
    name?: string;
    quantity?: number;
    deposit?: bigint;
    replacementValue?: bigint;
    weightKg?: number;
    volumeM3?: number;
    taxonomy?: { subcategoryId: string; unitId: string; policyId: string };
  }): Promise<string> {
    const taxonomy = input.taxonomy ?? (await this.createTaxonomy());
    const created = await catalogCreateItem(db, {
      vendorUserId: input.vendorUserId,
      storeId: input.storeId,
      subcategoryId: taxonomy.subcategoryId,
      unitId: taxonomy.unitId,
      cancellationPolicyId: taxonomy.policyId,
      name: input.name ?? "Fixture Draft Item",
      slug: this.unique("item"),
      quantity: input.quantity ?? 1,
      deposit: input.deposit ?? 0n,
      replacementValue: input.replacementValue ?? 0n,
      weightKg: input.weightKg ?? 1,
      volumeM3: input.volumeM3 ?? 0.01,
    });
    this.ids.item.push(created.id);
    return created.id;
  }

  async addItemImageViaService(itemId: string, vendorUserId: string, url = "https://example.test/e2e/item.jpg"): Promise<void> {
    await catalogAddItemImage(db, { itemId, url, vendorUserId });
  }

  async addRentalPriceTierViaService(
    itemId: string,
    vendorUserId: string,
    tier: { minDurationHours: number; maxDurationHours?: number; pricePerUnit: bigint } = {
      minDurationHours: 24,
      pricePerUnit: 100_000n,
    },
  ): Promise<void> {
    await catalogAddRentalPriceTier(db, itemId, { vendorUserId, ...tier });
  }

  async publishItemViaService(itemId: string, vendorUserId: string): Promise<void> {
    await catalogPublishItem(db, itemId, vendorUserId);
  }

  /** Pre-seed an existing block so a test can drive an overlapping one through the UI and expect rejection. */
  async blockSlotViaService(input: { itemId: string; slotIndex: number; period: Period }): Promise<string> {
    const id = await blockSlot(db, input);
    this.trackReservation(id);
    return id;
  }

  /** `block-slot-form.tsx` shows no list of past blocks — this is how a test observes the effect a successful block had. */
  async getAvailableQtyFor(itemId: string, period: Period): Promise<number> {
    return getAvailableQty(db, { itemId, period });
  }

  // ---------------------------------------------------------------------------
  // Vendor finance (Task 5 — VENDOR-014)
  // ---------------------------------------------------------------------------

  /** Same `requestWithdrawal` service the renter-scope `requestWithdrawalFor` above calls, scope "vendor" instead. */
  async requestVendorWithdrawalFor(input: {
    storeId: string;
    userId: string;
    amount: bigint;
    bankInfoId: string;
  }): Promise<{ withdrawalRequestId: string }> {
    const result = await requestWithdrawal(db, {
      scope: "vendor",
      scopeId: input.storeId,
      userId: input.userId,
      amount: input.amount,
      bankInfoId: input.bankInfoId,
    });
    return { withdrawalRequestId: result.withdrawalRequestId };
  }

  /**
   * Child -> parent, mirroring the FK graph.
   *
   * Every delete here is by FOREIGN KEY (itemId, userId, ...), not by a row id this class
   * tracked itself. That is deliberate: a test may create child rows through a service
   * call this class never sees (`identityService.requestEmailVerification`,
   * `catalogService.addItemImage`, `holdSlots`'s own reservation inserts, ...), so sweeping
   * by the FK catches those too. Most of these tables also cascade from their parent at
   * the DB level (identity's child tables, item's), which makes the explicit sweep
   * redundant-but-harmless for THOSE cases — it stops being redundant the moment a table
   * has `onDelete: "restrict"` (item -> subcategory/unit/cancellationPolicy, store ->
   * user), which is exactly why the ordering below still matters.
   */
  async cleanup(): Promise<void> {
    // `delivery_group.destinationAddressId -> user_address` is `onDelete: "restrict"`, so
    // every cart (which cascades to cart_line and delivery_group) must be gone before the
    // identity sweep below deletes user_address — otherwise that delete fails outright.
    await this.deleteAll(cart, this.ids.cart);

    // Ledger transactions carry `order_id` as a plain column, not an FK, so deleting the
    // order does NOT cascade to them. Collect them explicitly before the order goes.
    if (this.ids.order.length > 0) {
      const owned = await db
        .select({ id: ledgerTransaction.id })
        .from(ledgerTransaction)
        .where(inArray(ledgerTransaction.orderId, this.ids.order));
      this.ids.ledgerTransaction.push(...owned.map((row) => row.id));
    }

    if (this.ids.item.length > 0) {
      // Must precede `order_line`: `reservation.order_line_id` is RESTRICT (H6), so a live
      // reservation makes its order line undeletable.
      await db.delete(reservation).where(inArray(reservation.itemId, this.ids.item));
    }

    // Cascades order_line, order_line_status_history and payment_intent; nulls out
    // debt_claim.attached_order_id.
    if (this.ids.order.length > 0) {
      const ownedLines = db
        .select({ id: orderLine.id })
        .from(orderLine)
        .where(inArray(orderLine.orderId, this.ids.order));

      // `shipment.orderLineId` is RESTRICT (mirrors H6), so a live shipment makes its
      // order line undeletable — must go, cascading its own history, before order_line.
      await db
        .delete(shipmentStatusHistory)
        .where(inArray(shipmentStatusHistory.shipmentId, db.select({ id: shipment.id }).from(shipment).where(inArray(shipment.orderLineId, ownedLines))));
      await db.delete(shipment).where(inArray(shipment.orderLineId, ownedLines));

      // Dispute/review rows cascade from `order_line`, but sweep them explicitly first for
      // the same reason the item family is swept by FK: a test may have created them
      // through a service this class never sees.
      await db
        .delete(depositSettlement)
        .where(inArray(depositSettlement.orderLineId, ownedLines));
      await db
        .delete(disputeStatusHistory)
        .where(
          inArray(
            disputeStatusHistory.disputeId,
            db.select({ id: dispute.id }).from(dispute).where(inArray(dispute.orderLineId, ownedLines)),
          ),
        );
      await db
        .delete(disputeMessage)
        .where(
          inArray(
            disputeMessage.disputeId,
            db.select({ id: dispute.id }).from(dispute).where(inArray(dispute.orderLineId, ownedLines)),
          ),
        );
      await db.delete(dispute).where(inArray(dispute.orderLineId, ownedLines));
      await db.delete(review).where(inArray(review.orderLineId, ownedLines));
      await db.delete(reviewedUser).where(inArray(reviewedUser.orderLineId, ownedLines));

      await db.delete(orderLineStatusHistory).where(inArray(orderLineStatusHistory.orderLineId, ownedLines));
      await db.delete(paymentIntent).where(inArray(paymentIntent.orderId, this.ids.order));
      await db.delete(orderLine).where(inArray(orderLine.orderId, this.ids.order));
    }
    await this.deleteAll(debtClaim, this.ids.debtClaim);
    await this.deleteAll(order, this.ids.order);

    if (this.ids.webhookEvent.length > 0) {
      await db
        .delete(webhookEvent)
        .where(inArray(webhookEvent.providerEventId, this.ids.webhookEvent));
    }

    if (this.ids.item.length > 0) {
      await db.delete(itemImage).where(inArray(itemImage.itemId, this.ids.item));
      await db.delete(itemRentalPrice).where(inArray(itemRentalPrice.itemId, this.ids.item));
    }
    if (this.ids.promoCode.length > 0) {
      await db
        .delete(promoCodeUsage)
        .where(inArray(promoCodeUsage.promoCodeId, this.ids.promoCode));
    }
    if (this.ids.ledgerTransaction.length > 0) {
      // `ledger_entry_immutable` makes entries append-only, which is correct in production
      // and fatal for teardown. `session_replication_role` suspends user triggers for this
      // transaction only, so the guarantee is never weakened outside cleanup.
      await db.transaction(async (tx) => {
        await tx.execute(sql`SET LOCAL session_replication_role = 'replica'`);
        await tx
          .delete(ledgerEntry)
          .where(inArray(ledgerEntry.ledgerTransactionId, this.ids.ledgerTransaction));
        await tx
          .delete(ledgerTransaction)
          .where(inArray(ledgerTransaction.id, this.ids.ledgerTransaction));
      });
    }

    await this.deleteAll(ledgerAccount, this.ids.ledgerAccount);
    // Services create accounts on demand via `getOrCreateAccount`, so the fixture never
    // sees their ids. An account with no entries carries no information and is recreated
    // on the next post, so sweeping the empty ones keeps the table honest without
    // needing to track them.
    await db.execute(sql`
      DELETE FROM ledger_account a
       WHERE NOT EXISTS (SELECT 1 FROM ledger_entry e WHERE e.account_id = a.id)
    `);
    await this.deleteAll(promoCode, this.ids.promoCode);
    // item before subcategory/unit/cancellationPolicy: those are `onDelete: "restrict"`.
    await this.deleteAll(item, this.ids.item);
    await this.deleteAll(cancellationPolicy, this.ids.cancellationPolicy);
    await this.deleteAll(unit, this.ids.unit);
    await this.deleteAll(subcategory, this.ids.subcategory);
    await this.deleteAll(category, this.ids.category);
    // store before user: store.ownerId is `onDelete: "restrict"`.
    await this.deleteAll(store, this.ids.store);

    // Identity's own child tables all cascade from `user`, but sweep them explicitly by
    // userId first — same reasoning as the item family above (a test may have created
    // them through the service directly).
    if (this.ids.user.length > 0) {
      // Withdrawal rows reference `user` (RESTRICT) and `user_bank_info`, so they must go
      // before the identity sweep below. History cascades from the request.
      await db
        .delete(withdrawalHistory)
        .where(
          inArray(
            withdrawalHistory.withdrawalRequestId,
            db
              .select({ id: withdrawalRequest.id })
              .from(withdrawalRequest)
              .where(inArray(withdrawalRequest.requestedByUserId, this.ids.user)),
          ),
        );
      await db
        .delete(withdrawalRequest)
        .where(inArray(withdrawalRequest.requestedByUserId, this.ids.user));

      await db.delete(kycRequest).where(inArray(kycRequest.userId, this.ids.user));
      await db.delete(identification).where(inArray(identification.userId, this.ids.user));
      await db
        .delete(emailVerification)
        .where(inArray(emailVerification.userId, this.ids.user));
      await db
        .delete(phoneVerification)
        .where(inArray(phoneVerification.userId, this.ids.user));
      await db.delete(userAddress).where(inArray(userAddress.userId, this.ids.user));
      await db.delete(userBan).where(inArray(userBan.userId, this.ids.user));
      await db.delete(userBankInfo).where(inArray(userBankInfo.userId, this.ids.user));
      await db.delete(deviceToken).where(inArray(deviceToken.userId, this.ids.user));
      await db.delete(session).where(inArray(session.userId, this.ids.user));
      await db.delete(oauthAccount).where(inArray(oauthAccount.userId, this.ids.user));
      // No FK — `recipientId`/`actorId` are plain text (see schema comments), so these are
      // swept by value here rather than cascading.
      await db.delete(notification).where(inArray(notification.recipientId, this.ids.user));
      await db.delete(notificationDispatch).where(inArray(notificationDispatch.recipientId, this.ids.user));
      await db.delete(auditLog).where(inArray(auditLog.actorId, this.ids.user));
    }
    await this.deleteAll(user, this.ids.user);
  }

  private async deleteAll<T extends PgTable & { id: PgColumn }>(
    table: T,
    ids: string[],
  ): Promise<void> {
    if (ids.length === 0) return;
    await db.delete(table).where(inArray(table.id, ids));
  }
}
