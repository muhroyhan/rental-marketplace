import { describe, it, expect, afterEach } from "vitest";
import { db } from "@/db/client";
import { Fixtures } from "@/db/testing/fixtures";
import { recordAuditLog } from "./service";
import { listAuditLogs } from "./queries";

const fixtures = new Fixtures();
afterEach(async () => {
  await fixtures.cleanup();
});

describe("audit log — insert-only accountability trail (integration, real Postgres)", () => {
  it("records an entry that listAuditLogs can then read back, newest first", async () => {
    const adminId = await fixtures.createUser("admin");

    await recordAuditLog(db, { actorId: adminId, action: "user.ban", targetType: "user", targetId: "target-1" });
    await recordAuditLog(db, {
      actorId: adminId,
      action: "item.unpublish",
      targetType: "item",
      targetId: "target-2",
      metadata: { reason: "policy violation" },
    });

    const { entries } = await listAuditLogs(db, { actorId: adminId });
    expect(entries).toHaveLength(2);
    expect(entries[0].action).toBe("item.unpublish");
    expect(entries[0].metadata).toEqual({ reason: "policy violation" });
    expect(entries[1].action).toBe("user.ban");
  });

  it("filters by action", async () => {
    const adminId = await fixtures.createUser("admin");
    await recordAuditLog(db, { actorId: adminId, action: "user.ban", targetType: "user", targetId: "t1" });
    await recordAuditLog(db, { actorId: adminId, action: "item.unpublish", targetType: "item", targetId: "t2" });

    const { entries } = await listAuditLogs(db, { actorId: adminId, action: "user.ban" });
    expect(entries).toHaveLength(1);
    expect(entries[0].action).toBe("user.ban");
  });
});
