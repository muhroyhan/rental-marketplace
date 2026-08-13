import { describe, it, expect, afterEach } from "vitest";
import { eq } from "drizzle-orm";
import { db } from "@/db/client";
import { notification } from "@/db/schema/notification";
import { Fixtures } from "@/db/testing/fixtures";
import { InAppChannel } from "./inapp";

const fixtures = new Fixtures();
afterEach(async () => {
  await fixtures.cleanup();
});

describe("InAppChannel — persists so a future inbox can read it back (integration, real Postgres)", () => {
  it("inserts one notification row per send", async () => {
    const userId = await fixtures.createUser();
    const channel = new InAppChannel(db);

    await channel.send({ to: userId, subject: "Sewa berakhir", message: "Sewa Anda berakhir 24 jam lagi" });

    const rows = await db.select().from(notification).where(eq(notification.recipientId, userId));
    expect(rows).toHaveLength(1);
    expect(rows[0].title).toBe("Sewa berakhir");
    expect(rows[0].body).toBe("Sewa Anda berakhir 24 jam lagi");
    expect(rows[0].readAt).toBeNull();
  });
});
