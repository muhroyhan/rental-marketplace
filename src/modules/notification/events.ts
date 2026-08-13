import { eq } from "drizzle-orm";
import type { Database, Executor } from "@/db/executor";
import { order, orderLine } from "@/db/schema/order";
import { store, item } from "@/db/schema/catalog";
import { formatRupiah, type Rupiah } from "@/lib/money";
import { onceDedupeKey, sendNotification } from "./service";

/**
 * Event-driven notifications (audit U1.12).
 *
 * Fase 12 built the routing and then only five CRON reminders ever called it — every event
 * a person actually causes (a claim opened, a reply, a resolution, a reschedule decision, a
 * payout that failed) happened in silence. These are the triggers for the events that
 * gained a UI in Gelombang 3a, so a notification now has somewhere to point.
 *
 * ## Three rules every function here follows
 *
 * 1. **Called AFTER the transaction commits, never inside it.** `sendNotification` performs
 *    network I/O for the WhatsApp/email leg, and the wrappers that own these mutations run
 *    under `withSerializableRetry`, which re-executes its closure on `40001` — a send inside
 *    would go out once per attempt. Same reasoning as `dispatchWithdrawal` calling the payout
 *    provider outside its transaction (decision record 0005 §B2).
 *
 * 2. **Best-effort: they never throw into the caller.** The mutation has already committed
 *    by the time these run. Turning a failed notification into a failed `openDispute` would
 *    report "your claim was not filed" about a claim that was, which is worse than a missing
 *    message.
 *
 * 3. **`onceDedupeKey`, keyed on the thing that happened.** Every event here is a one-shot,
 *    so the key is the row it is about (`disputeId`, `messageId`, `withdrawalRequestId`) —
 *    not `dailyDedupeKey`, which exists so a RECURRING reminder can fire again tomorrow.
 */

type LineParties = {
  orderId: string;
  orderLineId: string;
  renterId: string;
  vendorUserId: string;
  itemName: string;
};

/**
 * Both sides of a line plus the ids their respective pages are keyed by.
 *
 * One query rather than each caller re-deriving it: "who are the two parties to this line"
 * is the same question `loadLineForParty` answers for authorization, and a second, subtly
 * different answer here is how the notification and the permission end up disagreeing about
 * who the vendor is.
 */
async function loadLineParties(executor: Executor, orderLineId: string): Promise<LineParties | null> {
  const [row] = await executor
    .select({
      orderId: orderLine.orderId,
      orderLineId: orderLine.id,
      renterId: order.renterId,
      vendorUserId: store.ownerId,
      itemName: item.name,
    })
    .from(orderLine)
    .innerJoin(order, eq(orderLine.orderId, order.id))
    .innerJoin(store, eq(orderLine.storeId, store.id))
    .innerJoin(item, eq(orderLine.itemId, item.id))
    .where(eq(orderLine.id, orderLineId));
  return row ?? null;
}

/** Swallow-and-log. See rule 2 above — the caller's mutation already succeeded. */
async function bestEffort(label: string, run: () => Promise<unknown>): Promise<void> {
  try {
    await run();
  } catch (error) {
    console.error(`[notification] ${label} failed`, error);
  }
}

/** Tell the renter, on their order page. */
function toRenter(parties: LineParties, input: { subject: string; message: string; key: string; critical?: boolean }) {
  return {
    recipientId: parties.renterId,
    category: input.critical ? ("critical" as const) : ("normal" as const),
    subject: input.subject,
    message: input.message,
    dedupeKeyBase: input.key,
    entity: { type: "order" as const, id: parties.orderId },
  };
}

/** Tell the vendor, on their order-line page. */
function toVendor(parties: LineParties, input: { subject: string; message: string; key: string; critical?: boolean }) {
  return {
    recipientId: parties.vendorUserId,
    category: input.critical ? ("critical" as const) : ("normal" as const),
    subject: input.subject,
    message: input.message,
    dedupeKeyBase: input.key,
    entity: { type: "order_line" as const, id: parties.orderLineId },
  };
}

/**
 * A claim was filed — tell the side that did NOT file it.
 *
 * Only the other party: the opener just watched their own submit succeed, and a notification
 * telling someone what they did a second ago is noise that trains people to ignore the inbox.
 */
export async function notifyDisputeOpened(
  db: Database,
  input: { disputeId: string; orderLineId: string; openedByUserId: string },
): Promise<void> {
  await bestEffort("dispute-opened", async () => {
    const parties = await loadLineParties(db, input.orderLineId);
    if (!parties) return;

    const openedByRenter = parties.renterId === input.openedByUserId;
    const key = onceDedupeKey("dispute-opened", input.disputeId);

    await sendNotification(
      db,
      openedByRenter
        ? toVendor(parties, {
            subject: "Sengketa dibuka untuk pesanan Anda",
            message: `Penyewa mengajukan sengketa untuk ${parties.itemName}. Buka untuk menanggapi.`,
            key,
            // Time-boxed by `dispute_window_ends_at` and the other side is waiting on a
            // reply — plan §2's bar for spending a WhatsApp message.
            critical: true,
          })
        : toRenter(parties, {
            subject: "Sengketa dibuka untuk pesanan Anda",
            message: `Pemilik barang mengajukan sengketa untuk ${parties.itemName}. Buka untuk menanggapi.`,
            key,
            critical: true,
          }),
    );
  });
}

/** A reply landed — tell whoever did not write it. */
export async function notifyDisputeMessage(
  db: Database,
  input: { messageId: string; orderLineId: string; senderUserId: string },
): Promise<void> {
  await bestEffort("dispute-message", async () => {
    const parties = await loadLineParties(db, input.orderLineId);
    if (!parties) return;

    const sentByRenter = parties.renterId === input.senderUserId;
    // Keyed by MESSAGE, not dispute — a thread has many replies and each is its own event.
    const key = onceDedupeKey("dispute-message", input.messageId);

    await sendNotification(
      db,
      sentByRenter
        ? toVendor(parties, {
            subject: "Balasan baru di sengketa",
            message: `Ada balasan baru pada sengketa untuk ${parties.itemName}.`,
            key,
          })
        : toRenter(parties, {
            subject: "Balasan baru di sengketa",
            message: `Ada balasan baru pada sengketa untuk ${parties.itemName}.`,
            key,
          }),
    );
  });
}

/**
 * An admin split the deposit — tell BOTH sides, because both just had money move and
 * neither of them triggered it.
 */
export async function notifyDisputeResolved(
  db: Database,
  input: { disputeId: string; orderLineId: string },
): Promise<void> {
  await bestEffort("dispute-resolved", async () => {
    const parties = await loadLineParties(db, input.orderLineId);
    if (!parties) return;

    const subject = "Sengketa sudah diputuskan";
    const message = `Sengketa untuk ${parties.itemName} sudah diputuskan admin. Buka untuk melihat rincian pembagian deposit.`;

    // Separate dedupe keys per side — `notification_dispatch.dedupe_key` is globally
    // unique, so one shared key would make the second recipient a silent "duplicate".
    await sendNotification(
      db,
      toRenter(parties, { subject, message, key: onceDedupeKey("dispute-resolved-renter", input.disputeId), critical: true }),
    );
    await sendNotification(
      db,
      toVendor(parties, { subject, message, key: onceDedupeKey("dispute-resolved-vendor", input.disputeId), critical: true }),
    );
  });
}

/** The renter asked to move dates — the vendor is the one who has to decide. */
export async function notifyRescheduleRequested(
  db: Database,
  input: { rescheduleRequestId: string; orderLineId: string; kind: "reschedule" | "extend" },
): Promise<void> {
  await bestEffort("reschedule-requested", async () => {
    const parties = await loadLineParties(db, input.orderLineId);
    if (!parties) return;

    await sendNotification(
      db,
      toVendor(parties, {
        subject: input.kind === "extend" ? "Permintaan perpanjangan sewa" : "Permintaan ubah tanggal",
        message: `Penyewa mengajukan ${
          input.kind === "extend" ? "perpanjangan" : "perubahan tanggal"
        } untuk ${parties.itemName}. Permintaan kedaluwarsa dalam 24 jam.`,
        key: onceDedupeKey("reschedule-requested", input.rescheduleRequestId),
        // The request expires in 24h (`RESCHEDULE_DECISION_TTL_HOURS`) and holds inventory
        // while it waits — a vendor who finds out late costs the renter the slot.
        critical: true,
      }),
    );
  });
}

/** The vendor decided — the renter is waiting on exactly this. */
export async function notifyRescheduleDecided(
  db: Database,
  input: {
    rescheduleRequestId: string;
    orderLineId: string;
    outcome: "declined" | "awaiting_payment" | "applied";
  },
): Promise<void> {
  await bestEffort("reschedule-decided", async () => {
    const parties = await loadLineParties(db, input.orderLineId);
    if (!parties) return;

    const message =
      input.outcome === "declined"
        ? `Pemilik menolak permintaan ubah jadwal untuk ${parties.itemName}.`
        : input.outcome === "awaiting_payment"
          ? `Pemilik menyetujui ubah jadwal untuk ${parties.itemName}. Selesaikan pembayaran selisihnya agar jadwal baru berlaku.`
          : `Jadwal baru untuk ${parties.itemName} sudah berlaku.`;

    await sendNotification(
      db,
      toRenter(parties, {
        subject: input.outcome === "declined" ? "Permintaan ubah jadwal ditolak" : "Permintaan ubah jadwal disetujui",
        message,
        key: onceDedupeKey("reschedule-decided", input.rescheduleRequestId),
        // `awaiting_payment` is on a clock and the renter must act; the other two are not.
        critical: input.outcome === "awaiting_payment",
      }),
    );
  });
}

/**
 * A payout did not go out.
 *
 * The one event on this list a user cannot discover by looking at the thing they just did:
 * the money left `vendor_available`/`renter_balance` hours ago, and without this the only
 * way to learn it bounced is to think to open the withdrawals page.
 *
 * `recipientId` is the REQUESTER, not the scope: a vendor withdrawal is scoped to a store,
 * and a store id in `recipientId` would land in the vendor inbox (which reads store ids)
 * but resolve to no contact, silently dropping the WhatsApp leg — the exact Fase 8 quirk
 * documented in decision record 0006. The person is who we need to reach here.
 */
export async function notifyWithdrawalFailed(
  db: Database,
  input: {
    withdrawalRequestId: string;
    requestedByUserId: string;
    scope: "renter" | "vendor";
    amount: Rupiah;
    reason: string;
  },
): Promise<void> {
  await bestEffort("withdrawal-failed", async () => {
    await sendNotification(db, {
      recipientId: input.requestedByUserId,
      // Money that was supposed to arrive and did not — the clearest "critical" on the list.
      category: "critical",
      subject: "Penarikan dana gagal",
      message: `Penarikan ${formatRupiah(input.amount)} gagal: ${input.reason}. Dana sudah dikembalikan ke saldo Anda.`,
      dedupeKeyBase: onceDedupeKey("withdrawal-failed", input.withdrawalRequestId),
      // Scope, not reader — see the enum comment. This row lands in the renter inbox either
      // way; only `scope` knows which withdrawals page actually lists it.
      entity: {
        type: input.scope === "vendor" ? "withdrawal_vendor" : "withdrawal_renter",
        id: input.withdrawalRequestId,
      },
    });
  });
}
