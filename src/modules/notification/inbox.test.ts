import { describe, it, expect, afterEach } from "vitest";
import { db } from "@/db/client";
import { notification } from "@/db/schema/notification";
import { Fixtures } from "@/db/testing/fixtures";
import { listNotificationsForRecipients, countUnreadNotifications } from "./queries";
import { markNotificationRead, markAllNotificationsRead } from "./service";

const fixtures = new Fixtures();
afterEach(async () => {
  await fixtures.cleanup();
});

async function seedNotification(recipientId: string, title = "Halo") {
  const [row] = await db
    .insert(notification)
    .values({ recipientId, title, body: "Isi notifikasi" })
    .returning({ id: notification.id });
  return row.id;
}

describe("listNotificationsForRecipients (sisa Fase 12)", () => {
  it("returns only notifications for the given recipients, newest first", async () => {
    const userA = await fixtures.createUser();
    const userB = await fixtures.createUser();
    await seedNotification(userA, "A1");
    await new Promise((r) => setTimeout(r, 5));
    await seedNotification(userA, "A2");
    await seedNotification(userB, "B1");

    const { notifications } = await listNotificationsForRecipients(db, [userA]);
    expect(notifications.map((n) => n.title)).toEqual(["A2", "A1"]);
  });

  it("merges multiple recipient ids (a vendor with several stores)", async () => {
    // `recipientId` carries no FK (it is a store.id for vendor-facing jobs, review of
    // Fase 8), so any two distinct fixture-tracked ids stand in fine here — what is under
    // test is the merge, not who the ids belong to.
    const storeA = await fixtures.createUser();
    const storeB = await fixtures.createUser();
    await seedNotification(storeA, "from A");
    await seedNotification(storeB, "from B");

    const { notifications } = await listNotificationsForRecipients(db, [storeA, storeB]);
    expect(notifications).toHaveLength(2);
  });

  it("empty recipient list returns empty, not everything", async () => {
    const userA = await fixtures.createUser();
    await seedNotification(userA);
    const { notifications } = await listNotificationsForRecipients(db, []);
    expect(notifications).toEqual([]);
  });
});

describe("countUnreadNotifications", () => {
  it("counts only unread rows for the given recipients", async () => {
    const userA = await fixtures.createUser();
    const id1 = await seedNotification(userA);
    await seedNotification(userA);
    expect(await countUnreadNotifications(db, [userA])).toBe(2);

    await markNotificationRead(db, { notificationId: id1, recipientIds: [userA] });
    expect(await countUnreadNotifications(db, [userA])).toBe(1);
  });
});

describe("markNotificationRead — guarded, not read-then-write", () => {
  it("marks exactly the matching row and is idempotent", async () => {
    const userA = await fixtures.createUser();
    const id = await seedNotification(userA);

    const first = await markNotificationRead(db, { notificationId: id, recipientIds: [userA] });
    expect(first).toBe(true);

    const second = await markNotificationRead(db, { notificationId: id, recipientIds: [userA] });
    expect(second).toBe(false); // already read — nothing to do

    const { notifications } = await listNotificationsForRecipients(db, [userA]);
    expect(notifications[0].readAt).not.toBeNull();
  });

  it("refuses to mark a notification belonging to someone else's recipients", async () => {
    const userA = await fixtures.createUser();
    const userB = await fixtures.createUser();
    const id = await seedNotification(userA);

    const result = await markNotificationRead(db, { notificationId: id, recipientIds: [userB] });
    expect(result).toBe(false);

    const { notifications } = await listNotificationsForRecipients(db, [userA]);
    expect(notifications[0].readAt).toBeNull();
  });
});

describe("markAllNotificationsRead", () => {
  it("marks every unread row for the recipients and reports the count", async () => {
    const userA = await fixtures.createUser();
    await seedNotification(userA);
    await seedNotification(userA);
    const otherId = await seedNotification(userA);
    await markNotificationRead(db, { notificationId: otherId, recipientIds: [userA] });

    const marked = await markAllNotificationsRead(db, { recipientIds: [userA] });
    expect(marked).toBe(2); // the already-read one is not re-counted

    expect(await countUnreadNotifications(db, [userA])).toBe(0);
  });

  it("a second run marks nothing", async () => {
    const userA = await fixtures.createUser();
    await seedNotification(userA);
    await markAllNotificationsRead(db, { recipientIds: [userA] });
    expect(await markAllNotificationsRead(db, { recipientIds: [userA] })).toBe(0);
  });
});
