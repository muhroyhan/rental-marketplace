"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import { Card, CardContent } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { unpublishItemAction } from "../../actions";

type ItemRow = { id: string; slug: string; name: string; isPublished: boolean; storeName: string };

export function ItemModerationList({ items }: { items: ItemRow[] }) {
  const router = useRouter();
  const [pendingId, setPendingId] = useState<string | null>(null);

  async function unpublish(itemId: string) {
    setPendingId(itemId);
    const result = await unpublishItemAction(itemId);
    setPendingId(null);
    if (!result.ok) {
      toast.error(result.error.message);
      return;
    }
    toast.success("Item diturunkan dari katalog.");
    router.refresh();
  }

  return (
    <div className="flex flex-col gap-2">
      {items.map((item) => (
        <Card key={item.id}>
          <CardContent className="flex items-center justify-between gap-4 py-3">
            <div className="flex flex-col">
              <span className="font-medium">{item.name}</span>
              <span className="text-xs text-muted-foreground">{item.storeName}</span>
            </div>
            <div className="flex items-center gap-3">
              <Badge variant={item.isPublished ? "success" : "secondary"}>
                {item.isPublished ? "Published" : "Draft"}
              </Badge>
              {item.isPublished && (
                <Button
                  variant="outline"
                  size="sm"
                  disabled={pendingId === item.id}
                  onClick={() => unpublish(item.id)}
                >
                  Unpublish
                </Button>
              )}
            </div>
          </CardContent>
        </Card>
      ))}
    </div>
  );
}
