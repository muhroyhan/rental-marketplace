"use client";

import { useState, useTransition } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import { Card, CardContent } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { EmptyState } from "@/components/renthub/empty-state";
import type { ActionResult } from "@/lib/action-result";

export type NotificationItem = {
  id: string;
  title: string;
  body: string;
  isRead: boolean;
  createdAtLabel: string;
  /**
   * Where clicking this goes (audit U1.20), already resolved by the page via
   * `notificationLinkFor` — the component does no mapping of its own. `null` for the five
   * Fase 8 cron reminders, which carry no entity and render as plain text exactly as before.
   */
  href: string | null;
};

/**
 * Shared between the renter and vendor inboxes (sisa Fase 12) — the two differ only in
 * which `recipientIds` their Server Actions resolve (session user id vs. owned store ids),
 * not in how the list renders or behaves.
 */
export function NotificationInbox({
  items,
  onMarkRead,
  onMarkAllRead,
}: {
  items: NotificationItem[];
  onMarkRead: (notificationId: string) => Promise<ActionResult<void>>;
  onMarkAllRead: () => Promise<ActionResult<{ marked: number }>>;
}) {
  const router = useRouter();
  const [pendingId, setPendingId] = useState<string | null>(null);
  const [isPending, startTransition] = useTransition();

  /**
   * Opening a notification marks it read, but navigation never waits on that: the write is
   * bookkeeping, and blocking the click on it — or cancelling the navigation because it
   * failed — would trade the thing the user asked for against the thing they did not.
   * `router.refresh()` is deliberately absent; we are leaving this page.
   */
  function markReadOnOpen(item: NotificationItem) {
    if (item.isRead) return;
    void onMarkRead(item.id).catch(() => {});
  }

  async function markRead(notificationId: string) {
    setPendingId(notificationId);
    const result = await onMarkRead(notificationId);
    setPendingId(null);
    if (!result.ok) {
      toast.error(result.error.message);
      return;
    }
    router.refresh();
  }

  function markAllRead() {
    startTransition(async () => {
      const result = await onMarkAllRead();
      if (!result.ok) {
        toast.error(result.error.message);
        return;
      }
      if (result.value.marked > 0) toast.success(`${result.value.marked} notifikasi ditandai dibaca`);
      router.refresh();
    });
  }

  const unreadCount = items.filter((item) => !item.isRead).length;

  if (items.length === 0) {
    return <EmptyState title="Belum ada notifikasi" description="Notifikasi baru akan muncul di sini." />;
  }

  return (
    <div className="flex flex-col gap-3">
      {unreadCount > 0 && (
        <div className="flex justify-end">
          <Button variant="outline" size="sm" disabled={isPending} onClick={markAllRead}>
            Tandai semua dibaca ({unreadCount})
          </Button>
        </div>
      )}
      <div className="flex flex-col gap-2">
        {items.map((item) => (
          <Card key={item.id} className={item.isRead ? "opacity-70" : undefined}>
            <CardContent className="flex items-start justify-between gap-4 py-3">
              <div className="flex flex-col gap-1">
                <div className="flex items-center gap-2">
                  {!item.isRead && <span className="size-2 shrink-0 rounded-full bg-primary" aria-hidden />}
                  {item.href ? (
                    /*
                      A real <Link>, not an onClick handler: middle-click, ctrl-click,
                      prefetch and "open in new tab" all come free, and a keyboard user gets
                      a link where a link is what this is.
                    */
                    <Link href={item.href} className="font-medium hover:underline" onClick={() => markReadOnOpen(item)}>
                      {item.title}
                    </Link>
                  ) : (
                    <span className="font-medium">{item.title}</span>
                  )}
                </div>
                <p className="text-sm text-muted-foreground">{item.body}</p>
                <span className="text-xs text-muted-foreground">{item.createdAtLabel}</span>
              </div>
              {!item.isRead && (
                <Button
                  variant="ghost"
                  size="sm"
                  disabled={pendingId === item.id}
                  onClick={() => markRead(item.id)}
                >
                  Tandai dibaca
                </Button>
              )}
            </CardContent>
          </Card>
        ))}
      </div>
    </div>
  );
}
