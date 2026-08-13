import { describe, it, expect, afterEach } from "vitest";
import { eq } from "drizzle-orm";
import { db } from "@/db/client";
import { item, store, cancellationPolicyTier } from "@/db/schema/catalog";
import { orderLine } from "@/db/schema/order";
import { notification } from "@/db/schema/notification";
import { Fixtures } from "@/db/testing/fixtures";
import type { Period } from "@/modules/availability/period";
import { addCartLine } from "@/modules/cart/service";
import { checkout, doTransitionOrderLine, inspectAndFinish } from "@/modules/order/service";
import { handlePaymentSucceededWebhook } from "@/modules/payment/service";
import { addDisputeMessage, openDispute, resolveDispute } from "@/modules/dispute/service";
import { notifyDisputeOpened } from "./events";
import { decideReschedule, requestReschedule } from "@/modules/order/reschedule";
import { createUserBankInfo } from "@/modules/identity/service";
import { failWithdrawal, requestWithdrawal } from "@/modules/withdrawal/service";
import { listNotificationsForRecipients } from "./queries";
import { notificationEntityOf, notificationLinkFor, type NotificationAudience } from "./link";

/**
 * Audit U1.12 + U1.20 — the event-driven triggers, and the href each one produces.
 *
 * Every test asserts the same two things, because together they are the whole feature: the
 * notification reached the RIGHT PERSON, and clicking it lands on a page that actually shows
 * the thing it is about. The href is computed with `notificationLinkFor` exactly as the two
 * inbox pages do, so "klik mengarah ke halaman yang tepat" is checked without a browser.
 */
const fixtures = new Fixtures();
afterEach(async () => {
  await fixtures.cleanup();
});

const JAN = (day: number): Date => new Date(Date.UTC(2026, 0, day));
const period = (from: number, to: number): Period => ({ start: JAN(from), end: JAN(to) });
const TIER = { minDurationHours: 24, maxDurationHours: 168, pricePerUnit: 100_000n };

const HOUR_MS = 60 * 60 * 1000;
const FUTURE_START = new Date(Date.now() + 30 * 24 * HOUR_MS);
const TARGET: Period = {
  start: FUTURE_START,
  end: new Date(FUTURE_START.getTime() + 48 * HOUR_MS),
};
const LIVE_PERIOD: Period = {
  start: new Date(Date.now() + 10 * 24 * HOUR_MS),
  end: new Date(Date.now() + 12 * 24 * HOUR_MS),
};

let eventCounter = 0;
function nextEventId(): string {
  eventCounter += 1;
  const id = `notif-events-${Date.now()}-${eventCounter}`;
  fixtures.trackWebhookEvent(id);
  return id;
}

/** The inbox for one person/store, with each row's href resolved the way the page does. */
async function inboxOf(recipientId: string, audience: NotificationAudience) {
  const { notifications } = await listNotificationsForRecipients(db, [recipientId]);
  return notifications.map((row) => ({
    title: row.title,
    href: notificationLinkFor(notificationEntityOf(row), audience),
  }));
}

async function seedPaidLine(rentalPeriod: Period = period(10, 12)) {
  const renterId = await fixtures.createUser();
  const cartId = await fixtures.createCart(renterId);
  const addressId = await fixtures.createUserAddress(renterId);
  const itemId = await fixtures.createItem({
    quantity: 1,
    deposit: 500_000n,
    weightKg: 1,
    rentalPriceTier: TIER,
  });

  const [policyRow] = await db
    .select({ cancellationPolicyId: item.cancellationPolicyId })
    .from(item)
    .where(eq(item.id, itemId));
  await db
    .insert(cancellationPolicyTier)
    .values([{ policyId: policyRow.cancellationPolicyId, minHoursBeforeStart: 0, refundPercent: 100 }]);

  await addCartLine(db, {
    userId: renterId,
    cartId,
    itemId,
    qty: 1,
    period: rentalPeriod,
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
  const [storeRow] = await db
    .select({ ownerId: store.ownerId })
    .from(store)
    .where(eq(store.id, line.storeId));

  return {
    renterId,
    orderId: result.orderId,
    orderLineId: line.id,
    vendorUserId: storeRow.ownerId,
    storeId: line.storeId,
  };
}

async function seedReturnedLine() {
  const seeded = await seedPaidLine();
  await db.transaction(async (tx) => {
    await doTransitionOrderLine(tx, { orderLineId: seeded.orderLineId, from: "awaitingConfirmation", to: "waitingForDelivery" });
    await doTransitionOrderLine(tx, { orderLineId: seeded.orderLineId, from: "waitingForDelivery", to: "outForDelivery" });
    await doTransitionOrderLine(tx, { orderLineId: seeded.orderLineId, from: "outForDelivery", to: "renting" });
  });
  await inspectAndFinish(db, { orderLineId: seeded.orderLineId, vendorUserId: seeded.vendorUserId });
  return seeded;
}

describe("dispute events (audit U1.12)", () => {
  it("opening notifies the OTHER side, linked to that side's own page", async () => {
    const seeded = await seedReturnedLine();

    await openDispute(db, {
      orderLineId: seeded.orderLineId,
      openedByUserId: seeded.renterId,
      reason: "Lensa retak",
    });

    // The vendor hears about it, on the vendor line page.
    const vendorInbox = await inboxOf(seeded.vendorUserId, "vendor");
    expect(vendorInbox).toHaveLength(1);
    expect(vendorInbox[0]).toEqual({
      title: "Sengketa dibuka untuk pesanan Anda",
      href: `/vendor/orders/${seeded.orderLineId}`,
    });

    // The opener does not — telling someone what they just did trains them to ignore the inbox.
    expect(await inboxOf(seeded.renterId, "renter")).toHaveLength(0);
  });

  it("a vendor-opened claim notifies the renter, linked to the renter's ORDER page", async () => {
    const seeded = await seedReturnedLine();

    await openDispute(db, {
      orderLineId: seeded.orderLineId,
      openedByUserId: seeded.vendorUserId,
      reason: "Barang tidak dikembalikan",
    });

    const renterInbox = await inboxOf(seeded.renterId, "renter");
    expect(renterInbox).toHaveLength(1);
    // Order id, not order-line id: the renter's page is keyed by the order.
    expect(renterInbox[0].href).toBe(`/orders/${seeded.orderId}`);
    expect(await inboxOf(seeded.vendorUserId, "vendor")).toHaveLength(0);
  });

  it("a reply notifies whoever did not write it", async () => {
    const seeded = await seedReturnedLine();
    const opened = await openDispute(db, {
      orderLineId: seeded.orderLineId,
      openedByUserId: seeded.renterId,
      reason: "Lensa retak",
    });

    await addDisputeMessage(db, {
      disputeId: opened.disputeId,
      senderUserId: seeded.vendorUserId,
      body: "Foto sebelum kirim terlampir",
    });

    const renterInbox = await inboxOf(seeded.renterId, "renter");
    expect(renterInbox.map((row) => row.title)).toEqual(["Balasan baru di sengketa"]);
    expect(renterInbox[0].href).toBe(`/orders/${seeded.orderId}`);

    // The vendor still has only the open notice — their own reply did not notify them.
    const vendorInbox = await inboxOf(seeded.vendorUserId, "vendor");
    expect(vendorInbox.map((row) => row.title)).toEqual(["Sengketa dibuka untuk pesanan Anda"]);
  });

  it("resolution notifies BOTH sides, each to their own page", async () => {
    const seeded = await seedReturnedLine();
    const adminId = await fixtures.createUser("admin");
    const opened = await openDispute(db, {
      orderLineId: seeded.orderLineId,
      openedByUserId: seeded.vendorUserId,
      reason: "rusak",
    });

    await resolveDispute(db, { disputeId: opened.disputeId, adminId, awardToVendor: 150_000n });

    const renterInbox = await inboxOf(seeded.renterId, "renter");
    const vendorInbox = await inboxOf(seeded.vendorUserId, "vendor");

    // Renter: the open notice (vendor filed it) plus the resolution.
    expect(renterInbox.map((row) => row.title)).toContain("Sengketa sudah diputuskan");
    expect(vendorInbox.map((row) => row.title)).toContain("Sengketa sudah diputuskan");

    // Separate dedupe keys per side — one shared key would silently drop the second.
    expect(renterInbox.find((row) => row.title === "Sengketa sudah diputuskan")?.href).toBe(
      `/orders/${seeded.orderId}`,
    );
    expect(vendorInbox.find((row) => row.title === "Sengketa sudah diputuskan")?.href).toBe(
      `/vendor/orders/${seeded.orderLineId}`,
    );
  });

  it("a notification that cannot be built resolves quietly instead of throwing", async () => {
    // Rule 2 in `events.ts`: the mutation has already committed by the time these run, so a
    // notification failure must never surface as "your claim was not filed" about a claim
    // that was. An order line that does not exist is the reachable way to make
    // `loadLineParties` come back empty.
    await expect(
      notifyDisputeOpened(db, {
        disputeId: "does-not-exist",
        orderLineId: "does-not-exist",
        openedByUserId: "does-not-exist",
      }),
    ).resolves.toBeUndefined();
  });
});

describe("reschedule events (audit U1.12)", () => {
  it("a request notifies the vendor on their line page", async () => {
    const seeded = await seedPaidLine(LIVE_PERIOD);

    await requestReschedule(db, {
      orderLineId: seeded.orderLineId,
      renterId: seeded.renterId,
      kind: "reschedule",
      newPeriod: TARGET,
    });

    const vendorInbox = await inboxOf(seeded.vendorUserId, "vendor");
    expect(vendorInbox).toHaveLength(1);
    expect(vendorInbox[0]).toEqual({
      title: "Permintaan ubah tanggal",
      href: `/vendor/orders/${seeded.orderLineId}`,
    });
    expect(await inboxOf(seeded.renterId, "renter")).toHaveLength(0);
  });

  it("a decline notifies the renter on their order page", async () => {
    const seeded = await seedPaidLine(LIVE_PERIOD);
    const requested = await requestReschedule(db, {
      orderLineId: seeded.orderLineId,
      renterId: seeded.renterId,
      kind: "reschedule",
      newPeriod: TARGET,
    });

    await decideReschedule(db, {
      rescheduleRequestId: requested.rescheduleRequestId,
      vendorUserId: seeded.vendorUserId,
      approve: false,
    });

    const renterInbox = await inboxOf(seeded.renterId, "renter");
    expect(renterInbox).toHaveLength(1);
    expect(renterInbox[0]).toEqual({
      title: "Permintaan ubah jadwal ditolak",
      href: `/orders/${seeded.orderId}`,
    });
  });

  it("an approval that costs money tells the renter to pay the difference", async () => {
    const seeded = await seedPaidLine(LIVE_PERIOD);
    // Longer than the original 2 days, so `priceDelta > 0` and the outcome is
    // `awaiting_payment` rather than applied-immediately.
    const longerTarget: Period = {
      start: FUTURE_START,
      end: new Date(FUTURE_START.getTime() + 5 * 24 * HOUR_MS),
    };
    const requested = await requestReschedule(db, {
      orderLineId: seeded.orderLineId,
      renterId: seeded.renterId,
      kind: "reschedule",
      newPeriod: longerTarget,
    });
    expect(requested.priceDelta).toBeGreaterThan(0n);

    await decideReschedule(db, {
      rescheduleRequestId: requested.rescheduleRequestId,
      vendorUserId: seeded.vendorUserId,
      approve: true,
    });

    const renterInbox = await inboxOf(seeded.renterId, "renter");
    expect(renterInbox.map((row) => row.title)).toEqual(["Permintaan ubah jadwal disetujui"]);
    expect(renterInbox[0].href).toBe(`/orders/${seeded.orderId}`);
  });
});

describe("withdrawal-failed event (audit U1.12)", () => {
  it("notifies the requester, linked to the RENTER withdrawals page for a renter payout", async () => {
    const userId = await fixtures.createUser();
    await fixtures.creditBalance(userId, 300_000n);
    const bank = await createUserBankInfo(db, {
      userId,
      bankName: "Bank Satu",
      accountNumber: "1234567890",
      accountHolderName: "Pemilik",
    });
    const requested = await requestWithdrawal(db, {
      scope: "renter",
      scopeId: userId,
      userId,
      amount: 300_000n,
      bankInfoId: bank.id,
    });

    await failWithdrawal(db, {
      withdrawalRequestId: requested.withdrawalRequestId,
      reason: "Nomor rekening tidak valid",
    });

    const inbox = await inboxOf(userId, "renter");
    expect(inbox).toHaveLength(1);
    expect(inbox[0].href).toBe("/account/withdrawals");

    const [row] = await db.select().from(notification).where(eq(notification.recipientId, userId));
    expect(row.title).toBe("Penarikan dana gagal");
    // The reason is the only thing that tells the user whether to fix their account number
    // or wait — it has to survive into the message, not be flattened to "Gagal".
    expect(row.body).toContain("Nomor rekening tidak valid");
  });

  it("a VENDOR payout still reaches the user's inbox, but links to the vendor page", async () => {
    const seeded = await seedPaidLine();
    const bank = await createUserBankInfo(db, {
      userId: seeded.vendorUserId,
      bankName: "Bank Satu",
      accountNumber: "1234567890",
      accountHolderName: "Pemilik",
    });

    // Give the store withdrawable money directly — settling a real line is Fase 8's job and
    // this test is about where the failure notice points.
    await fixtures.creditVendorAvailable(seeded.storeId, 200_000n);

    const requested = await requestWithdrawal(db, {
      scope: "vendor",
      scopeId: seeded.storeId,
      userId: seeded.vendorUserId,
      amount: 200_000n,
      bankInfoId: bank.id,
    });
    await failWithdrawal(db, {
      withdrawalRequestId: requested.withdrawalRequestId,
      reason: "Rekening ditolak bank",
    });

    // Addressed to the USER, so it arrives in the renter-side inbox...
    const inbox = await inboxOf(seeded.vendorUserId, "renter");
    expect(inbox).toHaveLength(1);
    // ...and still points at the only page that lists this withdrawal.
    expect(inbox[0].href).toBe("/vendor/withdrawals");
  });

  it("a no-op fail (already terminal) notifies nobody", async () => {
    const userId = await fixtures.createUser();
    await fixtures.creditBalance(userId, 300_000n);
    const bank = await createUserBankInfo(db, {
      userId,
      bankName: "Bank Satu",
      accountNumber: "1234567890",
      accountHolderName: "Pemilik",
    });
    const requested = await requestWithdrawal(db, {
      scope: "renter",
      scopeId: userId,
      userId,
      amount: 300_000n,
      bankInfoId: bank.id,
    });

    expect(
      await failWithdrawal(db, { withdrawalRequestId: requested.withdrawalRequestId, reason: "pertama" }),
    ).toBe(true);
    // Second call matches no row — the request is already `failed`.
    expect(
      await failWithdrawal(db, { withdrawalRequestId: requested.withdrawalRequestId, reason: "kedua" }),
    ).toBe(false);

    // Exactly one notice, not two: a racing reconcile run must not report a second failure.
    expect(await inboxOf(userId, "renter")).toHaveLength(1);
  });
});
