import { eq } from "drizzle-orm";
import type { Executor } from "@/db/executor";
import { auditLog } from "@/db/schema/admin";
import { user } from "@/db/schema/identity";
import { NotFoundError, UnauthorizedError } from "@/lib/errors";

/**
 * The actor claiming to be an admin actually is one (review Q1.1, generalised in R2.4).
 *
 * Lifted here from `dispute.service` because withdrawal ops needed the identical check and a
 * second copy is how two checks drift apart. This module was already the shared admin
 * dependency — both callers import `recordAuditLog` from it — so nothing new is coupled.
 *
 * Belongs in the service layer, not only in the Server Action: every `do*`/service function is
 * an exported entry point that jobs, tests and (soon) `/api/v1` reach without passing through
 * any action. "The UI checks it" is not a property the database or a future caller can rely
 * on. `message` is a parameter so each call site keeps saying what the user actually tried to
 * do, rather than a generic denial.
 */
export async function assertIsAdmin(
  executor: Executor,
  adminId: string,
  message = "Hanya admin yang bisa melakukan aksi ini",
): Promise<void> {
  const [row] = await executor.select({ role: user.role }).from(user).where(eq(user.id, adminId));
  if (!row) throw new NotFoundError("user", adminId);
  if (row.role !== "admin") throw new UnauthorizedError(message);
}

/**
 * Insert-only accountability trail. Called from INSIDE the admin action it records (e.g.
 * `identity.service.adminReviewKyc`), not from the Server Action layer — so a caller that
 * already holds a transaction (none do yet, but `catalog.service.unpublishItem` and
 * friends may grow one later) gets the write for free via `Executor`, instead of every
 * call site having to remember a second call.
 */
export async function recordAuditLog(
  executor: Executor,
  input: { actorId: string; action: string; targetType: string; targetId: string; metadata?: Record<string, unknown> },
): Promise<void> {
  await executor.insert(auditLog).values({
    actorId: input.actorId,
    action: input.action,
    targetType: input.targetType,
    targetId: input.targetId,
    metadata: input.metadata,
  });
}
