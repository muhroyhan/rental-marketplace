import { describe, it, expect, afterEach } from "vitest";
import { eq, sql } from "drizzle-orm";
import { db } from "@/db/client";
import { session } from "@/db/schema/identity";
import { order } from "@/db/schema/order";
import { store } from "@/db/schema/catalog";
import { Fixtures } from "@/db/testing/fixtures";
import type { Period } from "@/modules/availability/period";
import { addCartLine } from "@/modules/cart/service";
import { postLedgerTransaction } from "@/modules/ledger/service";
import { handlePaymentSucceededWebhook } from "@/modules/payment/service";
import { checkout, doTransitionOrderLine, inspectAndFinish } from "@/modules/order/service";
import { orderLine } from "@/db/schema/order";
import { item, cancellationPolicyTier } from "@/db/schema/catalog";
import { V1_RATE_LIMITS } from "@/lib/api/rate-limit";
import { POST as postCheckout } from "./checkout/route";
import { POST as postWithdrawal } from "./withdrawals/route";
import { POST as postDispute } from "./disputes/route";
import { POST as postDisputeMessage } from "./disputes/[disputeId]/messages/route";

/**
 * Fase 15 mutations, exercised through the exported route handlers against real Postgres.
 *
 * These assert the ROUTE's job — actor from the token, rate limit spent, shape validated,
 * idempotency honoured — and that it adds no authorization of its own but inherits the
 * service's. The business rules underneath are covered where they live.
 */
const fixtures = new Fixtures();
afterEach(async () => {
  await db.execute(sql`DELETE FROM rate_limit WHERE key LIKE 'v1:%'`);
  await fixtures.cleanup();
});

const JAN = (d: number) => new Date(Date.UTC(2026, 0, d));
const period = (a: number, b: number): Period => ({ start: JAN(a), end: JAN(b) });
const TIER = { minDurationHours: 24, maxDurationHours: 168, pricePerUnit: 100_000n };

let evt = 0;
function nextEventId(): string {
  evt += 1;
  const id = `v1-mut-evt-${Date.now()}-${evt}`;
  fixtures.trackWebhookEvent(id);
  return id;
}

async function issueToken(userId: string): Promise<string> {
  const token = `tok-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  await db.insert(session).values({ userId, token, expiresAt: new Date(Date.now() + 86_400_000) });
  return token;
}

function post(path: string, body: unknown, token?: string, idempotencyKey?: string): Request {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (token) headers.authorization = `Bearer ${token}`;
  if (idempotencyKey) headers["idempotency-key"] = idempotencyKey;
  return new Request(`https://renthub.local/api/v1${path}`, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
}

async function seedCart() {
  const renterId = await fixtures.createUser();
  const token = await issueToken(renterId);
  const cartId = await fixtures.createCart(renterId);
  const addressId = await fixtures.createUserAddress(renterId);
  const itemId = await fixtures.createItem({ quantity: 5, weightKg: 1, rentalPriceTier: TIER });
  await addCartLine(db, {
    userId: renterId,
    cartId,
    itemId,
    qty: 1,
    period: period(10, 12),
    destinationAddressId: addressId,
  });
  return { renterId, token, cartId };
}

// ===========================================================================
// POST /checkout
// ===========================================================================

describe("POST /api/v1/checkout", () => {
  it("401s without a token", async () => {
    const response = await postCheckout(post("/checkout", { cartId: "x" }));
    expect(response.status).toBe(401);
  });

  it("400s without an Idempotency-Key", async () => {
    const seeded = await seedCart();
    const response = await postCheckout(post("/checkout", { cartId: seeded.cartId }, seeded.token));

    expect(response.status).toBe(400);
    expect((await response.json()).error.message).toContain("Idempotency-Key");
  });

  it("creates the order and returns the ids the client needs to pay", async () => {
    const seeded = await seedCart();
    const response = await postCheckout(
      post("/checkout", { cartId: seeded.cartId }, seeded.token, "key-1"),
    );

    expect(response.status).toBe(201);
    const body = await response.json();
    expect(body.orderId).toBeTruthy();
    expect(body.paymentIntentId).toBeTruthy();
    // Money crosses the wire as a decimal string, never a JSON number.
    expect(typeof body.capturedTotal).toBe("string");
    fixtures.trackOrder(body.orderId);
  });

  it("REPLAYS the original response on a retry with the same key — one order, not two", async () => {
    const seeded = await seedCart();
    const key = `retry-${Date.now()}`;

    const first = await postCheckout(post("/checkout", { cartId: seeded.cartId }, seeded.token, key));
    const firstBody = await first.json();
    fixtures.trackOrder(firstBody.orderId);

    // The timeout retry: identical request, identical key.
    const second = await postCheckout(post("/checkout", { cartId: seeded.cartId }, seeded.token, key));
    const secondBody = await second.json();

    expect(second.status).toBe(first.status);
    // The point of the whole mechanism: the client recovers the ids of its own successful
    // call instead of a bare 409 it cannot act on.
    expect(secondBody).toEqual(firstBody);

    const orders = await db.select({ id: order.id }).from(order).where(eq(order.renterId, seeded.renterId));
    expect(orders).toHaveLength(1);
  });

  it("without the key, the same retry would only have produced an unusable conflict", async () => {
    const seeded = await seedCart();

    const first = await postCheckout(post("/checkout", { cartId: seeded.cartId }, seeded.token, "k-a"));
    fixtures.trackOrder((await first.json()).orderId);

    // A DIFFERENT key means a genuinely new operation — which the cart guard then refuses.
    // This is what a client without idempotency support experiences on every retry.
    const second = await postCheckout(post("/checkout", { cartId: seeded.cartId }, seeded.token, "k-b"));
    expect(second.status).toBe(409);
    const body = await second.json();
    expect(body.error.code).toBe("CONFLICT");
    expect(body.error.message).toContain("sudah pernah di-checkout");

    const orders = await db.select({ id: order.id }).from(order).where(eq(order.renterId, seeded.renterId));
    expect(orders).toHaveLength(1);
  });

  it("refuses the same key reused for a DIFFERENT payload", async () => {
    const seeded = await seedCart();
    const other = await seedCart();
    const key = `shared-${Date.now()}`;

    const first = await postCheckout(post("/checkout", { cartId: seeded.cartId }, seeded.token, key));
    fixtures.trackOrder((await first.json()).orderId);

    // Same key, different cart: a client bug that must surface, not be papered over by
    // replaying an unrelated response.
    const second = await postCheckout(post("/checkout", { cartId: other.cartId }, seeded.token, key));
    expect(second.status).toBe(409);
    expect((await second.json()).error.message).toContain("request yang berbeda");
  });

  it("cannot check out someone else's cart", async () => {
    const victim = await seedCart();
    const attacker = await seedCart();

    const response = await postCheckout(
      post("/checkout", { cartId: victim.cartId }, attacker.token, "k-x"),
    );
    expect(response.status).toBe(409);

    const orders = await db.select({ id: order.id }).from(order).where(eq(order.renterId, victim.renterId));
    expect(orders).toHaveLength(0);
  });

  it("rejects an actor id smuggled into the body", async () => {
    const seeded = await seedCart();
    const response = await postCheckout(
      post("/checkout", { cartId: seeded.cartId, renterId: "someone-else" }, seeded.token, "k-y"),
    );
    expect(response.status).toBe(400);
  });

  it("trips the checkout rate limit at request N+1", async () => {
    const seeded = await seedCart();
    const rule = V1_RATE_LIMITS.checkout;

    // Spend the budget on requests that fail validation — the limit is charged before the
    // body is even parsed, which is what makes it a defence rather than a formality.
    for (let i = 0; i < rule.max; i += 1) {
      const response = await postCheckout(post("/checkout", {}, seeded.token, `spend-${i}`));
      expect(response.status).toBe(400);
    }

    const limited = await postCheckout(post("/checkout", { cartId: seeded.cartId }, seeded.token, "k-z"));
    expect(limited.status).toBe(429);
    expect(limited.headers.get("Retry-After")).toBeTruthy();
  });
});

// ===========================================================================
// POST /withdrawals
// ===========================================================================

describe("POST /api/v1/withdrawals", () => {
  async function seedRenterBalance(amount: bigint) {
    const userId = await fixtures.createUser();
    await fixtures.creditBalance(userId, amount);
    const bankInfoId = await fixtures.createBankInfo(userId);
    const token = await issueToken(userId);
    return { userId, bankInfoId, token };
  }

  it("401s without a token", async () => {
    const response = await postWithdrawal(post("/withdrawals", {}));
    expect(response.status).toBe(401);
  });

  it("creates a withdrawal for the token holder", async () => {
    const seeded = await seedRenterBalance(500_000n);
    const response = await postWithdrawal(
      post(
        "/withdrawals",
        { scope: "renter", scopeId: seeded.userId, amount: "200000", bankInfoId: seeded.bankInfoId },
        seeded.token,
      ),
    );

    expect(response.status).toBe(201);
    const body = await response.json();
    expect(body.withdrawalRequestId).toBeTruthy();
    expect(body.amount).toBe("200000");
  });

  it("refuses withdrawing from someone else's balance", async () => {
    const victim = await seedRenterBalance(500_000n);
    const attacker = await seedRenterBalance(0n);

    const response = await postWithdrawal(
      post(
        "/withdrawals",
        { scope: "renter", scopeId: victim.userId, amount: "200000", bankInfoId: victim.bankInfoId },
        attacker.token,
      ),
    );
    expect(response.status).toBe(401);
    expect((await response.json()).error.code).toBe("UNAUTHORIZED");
  });

  it("refuses a vendor scope naming a store the caller does not own", async () => {
    const owner = await fixtures.createUser();
    const [storeRow] = await db
      .insert(store)
      .values({
        ownerId: owner,
        name: "Someone Else Store",
        slug: `wd-api-${Date.now()}`,
        city: "Jakarta",
        province: "DKI Jakarta",
      })
      .returning({ id: store.id });
    fixtures.trackStore(storeRow.id);
    await db.transaction(async (tx) => {
      const id = await postLedgerTransaction(tx, {
        kind: "adjustment",
        description: "test: seed vendor_available",
        entries: [
          { kind: "platform_cash", scopeId: null, amount: 500_000n },
          { kind: "vendor_available", scopeId: storeRow.id, amount: -500_000n },
        ],
      });
      if (id) fixtures.trackLedgerTransaction(id);
    });

    const attacker = await seedRenterBalance(0n);
    const response = await postWithdrawal(
      post(
        "/withdrawals",
        { scope: "vendor", scopeId: storeRow.id, amount: "100000", bankInfoId: attacker.bankInfoId },
        attacker.token,
      ),
    );
    expect(response.status).toBe(401);
  });

  it("rejects a money amount sent as a JSON number", async () => {
    const seeded = await seedRenterBalance(500_000n);
    const response = await postWithdrawal(
      post(
        "/withdrawals",
        { scope: "renter", scopeId: seeded.userId, amount: 200000, bankInfoId: seeded.bankInfoId },
        seeded.token,
      ),
    );
    expect(response.status).toBe(400);
  });

  it("trips the withdrawal rate limit", async () => {
    const seeded = await seedRenterBalance(500_000n);
    const rule = V1_RATE_LIMITS.withdrawalRequest;

    for (let i = 0; i < rule.max; i += 1) {
      await postWithdrawal(post("/withdrawals", {}, seeded.token));
    }
    const limited = await postWithdrawal(post("/withdrawals", {}, seeded.token));
    expect(limited.status).toBe(429);
  });
});

// ===========================================================================
// POST /disputes and /disputes/{id}/messages
// ===========================================================================

describe("POST /api/v1/disputes", () => {
  async function seedReturnedLine() {
    const renterId = await fixtures.createUser();
    const cartId = await fixtures.createCart(renterId);
    const addressId = await fixtures.createUserAddress(renterId);
    const itemId = await fixtures.createItem({
      quantity: 1,
      deposit: 500_000n,
      weightKg: 1,
      rentalPriceTier: TIER,
    });
    const [pol] = await db
      .select({ cancellationPolicyId: item.cancellationPolicyId })
      .from(item)
      .where(eq(item.id, itemId));
    await db
      .insert(cancellationPolicyTier)
      .values([{ policyId: pol.cancellationPolicyId, minHoursBeforeStart: 0, refundPercent: 100 }]);

    await addCartLine(db, {
      userId: renterId,
      cartId,
      itemId,
      qty: 1,
      period: period(10, 12),
      destinationAddressId: addressId,
    });
    const result = await checkout(db, { cartId, renterId });
    fixtures.trackOrder(result.orderId);
    await handlePaymentSucceededWebhook(db, {
      provider: "mock",
      providerEventId: nextEventId(),
      paymentIntentId: result.paymentIntentId,
    });

    const [line] = await db.select().from(orderLine).where(eq(orderLine.orderId, result.orderId));
    const [itemRow] = await db.select({ storeId: item.storeId }).from(item).where(eq(item.id, line.itemId));
    const [storeRow] = await db
      .select({ ownerId: store.ownerId })
      .from(store)
      .where(eq(store.id, itemRow.storeId));

    await db.transaction(async (tx) => {
      await doTransitionOrderLine(tx, { orderLineId: line.id, from: "awaitingConfirmation", to: "waitingForDelivery" });
      await doTransitionOrderLine(tx, { orderLineId: line.id, from: "waitingForDelivery", to: "outForDelivery" });
      await doTransitionOrderLine(tx, { orderLineId: line.id, from: "outForDelivery", to: "renting" });
    });
    await inspectAndFinish(db, { orderLineId: line.id, vendorUserId: storeRow.ownerId });

    return {
      renterId,
      renterToken: await issueToken(renterId),
      vendorUserId: storeRow.ownerId,
      vendorToken: await issueToken(storeRow.ownerId),
      orderLineId: line.id,
    };
  }

  it("401s without a token", async () => {
    const response = await postDispute(post("/disputes", { orderLineId: "x", reason: "y" }));
    expect(response.status).toBe(401);
  });

  it("lets the vendor of the line open one", async () => {
    const seeded = await seedReturnedLine();
    const response = await postDispute(
      post("/disputes", { orderLineId: seeded.orderLineId, reason: "rusak", claimAmount: "200000" }, seeded.vendorToken),
    );

    expect(response.status).toBe(201);
    const body = await response.json();
    expect(body.disputeId).toBeTruthy();
    expect(body.role).toBe("vendor");
  });

  it("refuses a stranger who is party to neither side", async () => {
    const seeded = await seedReturnedLine();
    const stranger = await fixtures.createUser();
    const strangerToken = await issueToken(stranger);

    const response = await postDispute(
      post("/disputes", { orderLineId: seeded.orderLineId, reason: "numpang" }, strangerToken),
    );
    expect(response.status).toBe(401);
  });

  it("enforces one live dispute per line", async () => {
    const seeded = await seedReturnedLine();
    await postDispute(post("/disputes", { orderLineId: seeded.orderLineId, reason: "rusak" }, seeded.vendorToken));

    const second = await postDispute(
      post("/disputes", { orderLineId: seeded.orderLineId, reason: "tidak sesuai" }, seeded.renterToken),
    );
    expect(second.status).toBe(409);
  });

  it("accepts a message from the other party, and refuses a stranger", async () => {
    const seeded = await seedReturnedLine();
    const opened = await postDispute(
      post("/disputes", { orderLineId: seeded.orderLineId, reason: "rusak" }, seeded.vendorToken),
    );
    const { disputeId } = await opened.json();

    const fromRenter = await postDisputeMessage(
      post(`/disputes/${disputeId}/messages`, { body: "Kerusakan sudah ada sebelumnya" }, seeded.renterToken),
      { params: Promise.resolve({ disputeId }) },
    );
    expect(fromRenter.status).toBe(201);
    expect((await fromRenter.json()).messageId).toBeTruthy();

    const stranger = await issueToken(await fixtures.createUser());
    const fromStranger = await postDisputeMessage(
      post(`/disputes/${disputeId}/messages`, { body: "halo" }, stranger),
      { params: Promise.resolve({ disputeId }) },
    );
    expect(fromStranger.status).toBe(401);
  });

  it("rejects an empty message body", async () => {
    const seeded = await seedReturnedLine();
    const opened = await postDispute(
      post("/disputes", { orderLineId: seeded.orderLineId, reason: "rusak" }, seeded.vendorToken),
    );
    const { disputeId } = await opened.json();

    const response = await postDisputeMessage(
      post(`/disputes/${disputeId}/messages`, { body: "   " }, seeded.renterToken),
      { params: Promise.resolve({ disputeId }) },
    );
    expect(response.status).toBe(400);
  });

  it("trips the disputeWrite rate limit, shared across open and message", async () => {
    const seeded = await seedReturnedLine();
    const rule = V1_RATE_LIMITS.disputeWrite;

    for (let i = 0; i < rule.max; i += 1) {
      await postDispute(post("/disputes", {}, seeded.vendorToken));
    }

    // Spent on `/disputes`, but the message endpoint shares the bucket — otherwise a spammer
    // would alternate between them for twice the allowance.
    const limited = await postDisputeMessage(
      post("/disputes/x/messages", { body: "halo" }, seeded.vendorToken),
      { params: Promise.resolve({ disputeId: "x" }) },
    );
    expect(limited.status).toBe(429);
  });
});
