import { and, desc, eq, lt } from "drizzle-orm";
import type { Executor } from "@/db/executor";
import { auditLog } from "@/db/schema/admin";

/** Read-only queries feeding the admin UI (mirrors `notification/queries.ts`'s pattern). */

export type AuditLogEntry = typeof auditLog.$inferSelect;

export async function listAuditLogs(
  executor: Executor,
  filter: { actorId?: string; action?: string; cursor?: string; limit?: number } = {},
): Promise<{ entries: AuditLogEntry[]; nextCursor: string | null }> {
  const limit = filter.limit ?? 50;

  const conditions = [];
  if (filter.actorId) conditions.push(eq(auditLog.actorId, filter.actorId));
  if (filter.action) conditions.push(eq(auditLog.action, filter.action));
  if (filter.cursor) conditions.push(lt(auditLog.createdAt, new Date(Number(filter.cursor))));

  const rows = await executor
    .select()
    .from(auditLog)
    .where(conditions.length > 0 ? and(...conditions) : undefined)
    .orderBy(desc(auditLog.createdAt))
    .limit(limit + 1);

  const page = rows.slice(0, limit);
  const nextCursor = rows.length > limit ? page[page.length - 1].createdAt.getTime().toString() : null;
  return { entries: page, nextCursor };
}
