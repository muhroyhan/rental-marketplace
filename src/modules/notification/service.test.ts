import { describe, it, expect, afterEach } from "vitest";
import { eq } from "drizzle-orm";
import { db } from "@/db/client";
import { user } from "@/db/schema/identity";
import { notification, notificationDispatch } from "@/db/schema/notification";
import { Fixtures } from "@/db/testing/fixtures";
import { dispatchOnce, sendNotification } from "./service";

const fixtures = new Fixtures();
afterEach(async () => {
  await fixtures.cleanup();
});

describe("dispatchOnce — send exactly once per dedupeKey (integration, real Postgres)", () => {
  it("only calls send() the first time a dedupeKey is claimed", async () => {
    const userId = await fixtures.createUser();
    let calls = 0;
    const dedupeKey = `test-dedupe-${userId}`;

    const first = await dispatchOnce(db, {
      dedupeKey,
      channel: "in_app",
      recipientId: userId,
      send: async () => {
        calls += 1;
      },
    });
    const second = await dispatchOnce(db, {
      dedupeKey,
      channel: "in_app",
      recipientId: userId,
      send: async () => {
        calls += 1;
      },
    });

    expect(first).toEqual({ sent: true });
    expect(second).toEqual({ sent: false, reason: "duplicate" });
    expect(calls).toBe(1);
  });
});

describe("sendNotification — priority routing (plan §2, integration, real Postgres)", () => {
  it("critical: writes in-app AND attempts WhatsApp when the recipient has a phone", async () => {
    const userId = await fixtures.createUser();
    await db.update(user).set({ phone: "+6281234567890" }).where(eq(user.id, userId));

    const result = await sendNotification(db, {
      recipientId: userId,
      category: "critical",
      subject: "Sewa segera berakhir",
      message: "Sewa Anda berakhir 24 jam lagi",
      dedupeKeyBase: `test-critical-${userId}`,
    });

    expect(result.inApp.sent).toBe(true);
    expect(result.secondary?.sent).toBe(true);

    const dispatched = await db
      .select({ channel: notificationDispatch.channel })
      .from(notificationDispatch)
      .where(eq(notificationDispatch.recipientId, userId));
    expect(dispatched.map((row) => row.channel).sort()).toEqual(["in_app", "whatsapp"]);

    const rows = await db.select().from(notification).where(eq(notification.recipientId, userId));
    expect(rows).toHaveLength(1);
  });

  it("normal: writes in-app AND attempts email, never WhatsApp", async () => {
    const userId = await fixtures.createUser();
    await db.update(user).set({ phone: "+6281234567891" }).where(eq(user.id, userId));

    const result = await sendNotification(db, {
      recipientId: userId,
      category: "normal",
      subject: "Keranjang menunggu",
      message: "Masih ada barang di keranjang",
      dedupeKeyBase: `test-normal-${userId}`,
    });

    expect(result.inApp.sent).toBe(true);
    expect(result.secondary?.sent).toBe(true);

    const dispatched = await db
      .select({ channel: notificationDispatch.channel })
      .from(notificationDispatch)
      .where(eq(notificationDispatch.recipientId, userId));
    expect(dispatched.map((row) => row.channel).sort()).toEqual(["email", "in_app"]);
  });

  it("degrades to in-app only when recipientId does not resolve to a user (e.g. a storeId)", async () => {
    const fakeRecipientId = `not-a-user-${Date.now()}`;

    const result = await sendNotification(db, {
      recipientId: fakeRecipientId,
      category: "critical",
      subject: "Pesanan menunggu dikirim",
      message: "Order line menunggu dikirim",
      dedupeKeyBase: `test-degrade-${fakeRecipientId}`,
    });

    expect(result.inApp.sent).toBe(true);
    expect(result.secondary).toBeNull();

    await db.delete(notification).where(eq(notification.recipientId, fakeRecipientId));
    await db.delete(notificationDispatch).where(eq(notificationDispatch.recipientId, fakeRecipientId));
  });

  it("each channel gets its own dedupe key — in-app and secondary do not collide", async () => {
    const userId = await fixtures.createUser();
    await db.update(user).set({ phone: "+6281234567892" }).where(eq(user.id, userId));

    const base = `test-collide-${userId}`;
    const first = await sendNotification(db, {
      recipientId: userId,
      category: "critical",
      subject: "x",
      message: "y",
      dedupeKeyBase: base,
    });
    const second = await sendNotification(db, {
      recipientId: userId,
      category: "critical",
      subject: "x",
      message: "y",
      dedupeKeyBase: base,
    });

    expect(first.inApp.sent).toBe(true);
    expect(first.secondary?.sent).toBe(true);
    expect(second.inApp.sent).toBe(false);
    expect(second.secondary?.sent).toBe(false);
  });
});
