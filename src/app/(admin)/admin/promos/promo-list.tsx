"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import { Card, CardContent } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { deactivatePromoCodeAction } from "./actions";

type PromoRow = {
  id: string;
  code: string;
  type: string;
  scope: string;
  status: string;
  valueLabel: string;
  window: string;
};

export function PromoList({ promoCodes }: { promoCodes: PromoRow[] }) {
  const router = useRouter();
  const [pendingId, setPendingId] = useState<string | null>(null);

  async function deactivate(promoCodeId: string) {
    setPendingId(promoCodeId);
    const result = await deactivatePromoCodeAction(promoCodeId);
    setPendingId(null);
    if (!result.ok) {
      toast.error(result.error.message);
      return;
    }
    toast.success("Promo dinonaktifkan.");
    router.refresh();
  }

  return (
    <div className="flex flex-col gap-2">
      {promoCodes.map((promo) => (
        <Card key={promo.id}>
          <CardContent className="flex items-center justify-between gap-4 py-3">
            <div className="flex flex-col">
              <span className="font-medium">{promo.code}</span>
              <span className="text-xs text-muted-foreground">
                {promo.type} · {promo.scope} · {promo.valueLabel} · {promo.window}
              </span>
            </div>
            <div className="flex items-center gap-3">
              <Badge
                variant={
                  promo.status === "active"
                    ? "success"
                    : promo.status === "scheduled"
                      ? "warning"
                      : promo.status === "disabled"
                        ? "destructive"
                        : "secondary"
                }
              >
                {promo.status}
              </Badge>
              {promo.status !== "disabled" && (
                <Button
                  variant="outline"
                  size="sm"
                  disabled={pendingId === promo.id}
                  onClick={() => deactivate(promo.id)}
                >
                  Nonaktifkan
                </Button>
              )}
            </div>
          </CardContent>
        </Card>
      ))}
    </div>
  );
}
