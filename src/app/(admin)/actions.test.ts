import { describe, it, expect, afterEach, beforeEach, vi } from "vitest";
import { eq } from "drizzle-orm";
import { db } from "@/db/client";
import { user } from "@/db/schema/identity";
import { Fixtures } from "@/db/testing/fixtures";
import { listAuditLogs } from "@/modules/admin/queries";

vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));

const currentUser = vi.hoisted(() => ({ id: "", role: "user" as "user" | "admin" }));
vi.mock("@/lib/session", async () => {
  const { UnauthorizedError } = await import("@/lib/errors");
  return {
    requireRole: async (role: "admin") => {
      if (!currentUser.id) throw new Error("test did not set a current user");
      if (currentUser.role !== role) throw new UnauthorizedError(`Requires role ${role}`);
      return { user: { id: currentUser.id, role: currentUser.role } };
    },
  };
});

const { setUserRoleAction } = await import("./actions");

const fixtures = new Fixtures();
beforeEach(() => {
  currentUser.id = "";
  currentUser.role = "user";
});
afterEach(async () => {
  await fixtures.cleanup();
});

async function emailOf(userId: string): Promise<string> {
  const [row] = await db.select({ email: user.email }).from(user).where(eq(user.id, userId));
  return row.email;
}

describe("setUserRoleAction (Q3.1)", () => {
  it("promotes a user to admin and audits it", async () => {
    const adminId = await fixtures.createUser("admin");
    const targetId = await fixtures.createUser();
    currentUser.id = adminId;
    currentUser.role = "admin";

    const result = await setUserRoleAction({ email: await emailOf(targetId), role: "admin" });

    expect(result.ok).toBe(true);
    const [row] = await db.select({ role: user.role }).from(user).where(eq(user.id, targetId));
    expect(row.role).toBe("admin");

    const { entries } = await listAuditLogs(db, { actorId: adminId });
    expect(entries[0]).toMatchObject({ action: "user.role_change", targetId });
    expect(entries[0].metadata).toEqual({ fromRole: "user", toRole: "admin" });
  });

  it("refuses a non-admin caller — the whole point of the gate", async () => {
    const plainUser = await fixtures.createUser();
    const target = await fixtures.createUser();
    currentUser.id = plainUser;
    currentUser.role = "user";

    const result = await setUserRoleAction({ email: await emailOf(target), role: "admin" });

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe("UNAUTHORIZED");
    const [row] = await db.select({ role: user.role }).from(user).where(eq(user.id, target));
    expect(row.role).toBe("user");
  });

  it("refuses to demote the last admin (Q3.2 reused)", async () => {
    const onlyAdmin = await fixtures.createUser("admin");
    currentUser.id = onlyAdmin;
    currentUser.role = "admin";

    const result = await setUserRoleAction({ email: await emailOf(onlyAdmin), role: "user" });

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe("CONFLICT");
    const [row] = await db.select({ role: user.role }).from(user).where(eq(user.id, onlyAdmin));
    expect(row.role).toBe("admin");
  });

  it("reports an unknown email as a validation error", async () => {
    const adminId = await fixtures.createUser("admin");
    currentUser.id = adminId;
    currentUser.role = "admin";

    const result = await setUserRoleAction({ email: "nobody@renthub.local", role: "admin" });

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe("VALIDATION_ERROR");
  });
});
