import type { Metadata } from "next";
import { db } from "@/db/client";
import { requireRole } from "@/lib/session";
import { listAuditLogs } from "@/modules/admin/queries";
import { EmptyState } from "@/components/renthub/empty-state";
import { Card, CardContent } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Button } from "@/components/ui/button";
import { formatJakarta } from "@/lib/time";

export const metadata: Metadata = {
  title: "Audit Log — Admin RentHub",
  robots: { index: false, follow: false },
};

export default async function AdminAuditLogPage({
  searchParams,
}: {
  searchParams: Promise<{ actorId?: string; action?: string }>;
}) {
  await requireRole("admin");
  const { actorId, action } = await searchParams;
  const { entries } = await listAuditLogs(db, { actorId, action });

  return (
    <div className="flex flex-col gap-6">
      <h1 className="text-2xl font-semibold">Audit Log</h1>

      <form className="flex flex-wrap items-end gap-3" action="/admin/audit-log">
        <div className="flex flex-col gap-1">
          <label htmlFor="actorId" className="text-xs text-muted-foreground">
            Actor ID
          </label>
          <Input id="actorId" name="actorId" defaultValue={actorId} className="w-52" />
        </div>
        <div className="flex flex-col gap-1">
          <label htmlFor="action" className="text-xs text-muted-foreground">
            Action
          </label>
          <Input id="action" name="action" defaultValue={action} className="w-52" placeholder="mis. user.ban" />
        </div>
        <Button type="submit" variant="outline">
          Filter
        </Button>
      </form>

      {entries.length === 0 ? (
        <EmptyState title="Tidak ada entri" description="Belum ada aksi admin yang tercatat." />
      ) : (
        <div className="flex flex-col gap-2">
          {entries.map((entry) => (
            <Card key={entry.id}>
              <CardContent className="flex flex-col gap-1 py-3 text-sm">
                <div className="flex items-center justify-between">
                  <span className="font-medium">{entry.action}</span>
                  <span className="text-xs text-muted-foreground">{formatJakarta(entry.createdAt)}</span>
                </div>
                <span className="text-xs text-muted-foreground">
                  actor={entry.actorId} · target={entry.targetType}:{entry.targetId}
                </span>
                {entry.metadata && (
                  <pre className="overflow-x-auto rounded-md bg-muted p-2 text-xs">
                    {JSON.stringify(entry.metadata, null, 2)}
                  </pre>
                )}
              </CardContent>
            </Card>
          ))}
        </div>
      )}
    </div>
  );
}
