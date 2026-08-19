"use client";

import { useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { OrderStatusBadge, ORDER_STATUS_LABEL } from "@/components/renthub/order-status-badge";
import { DisputePanel } from "@/components/renthub/dispute-panel";
import { RescheduleDecision } from "@/components/renthub/reschedule-panel";
import { RenterReviewPanel } from "@/components/renthub/review-panel";
import { formatRupiah } from "@/lib/money";
import { formatJakarta } from "@/lib/time";
import type { ActionResult } from "@/lib/action-result";
import { GuideAnchor } from "@/components/guide/guide-anchor";
import {
  confirmOrderAction,
  declineOrderAction,
  leaveStoreAction,
  dispatchAction,
  retryDispatchAction,
  inspectAndFinishAction,
} from "./actions";
import type { VendorLineDetailView } from "./types";

const SHIPMENT_STATUS_LABEL: Record<string, string> = {
  requested: "Diminta",
  picked_up: "Diambil kurir",
  in_transit: "Dalam perjalanan",
  on_hold: "Tertahan",
  delivered: "Terkirim",
  failed: "Gagal",
  cancelled: "Dibatalkan",
  returning: "Dalam perjalanan kembali",
  returned: "Sudah kembali",
  disposed: "Dibuang",
};

/**
 * Each button's visibility mirrors the SPECIFIC hardcoded `from` status the corresponding
 * `order.service` function checks internally (`confirmOrder`/`declineOrder` both require
 * `awaitingConfirmation`, `leaveStore` requires `waitingForPickup`, `dispatchAction`
 * requires `waitingForDelivery` for `outForDelivery`, `inspectAndFinish` requires
 * `renting`) — read directly from the code, not assumed. This is intentionally a direct
 * status comparison rather than routing through `canTransition`: each action maps to
 * exactly one source status with no branching, so mirroring the service's own literal
 * matches it more precisely than a general N-to-M transition check would.
 */
export function OrderLineView({ initial: line }: { initial: VendorLineDetailView }) {
  const router = useRouter();
  const [pending, setPending] = useState(false);

  async function run<T>(action: () => Promise<ActionResult<T>>, successMessage: string) {
    setPending(true);
    const result = await action();
    setPending(false);

    if (!result.ok) {
      if (result.error.code === "ILLEGAL_TRANSITION" || result.error.code === "CONFLICT") {
        toast.error("Status pesanan sudah berubah, memuat ulang...");
        router.refresh();
        return;
      }
      toast.error(result.error.message);
      return;
    }

    toast.success(successMessage);
    router.refresh();
  }

  const lineTotal =
    BigInt(line.rentSubtotal) + BigInt(line.renterFee) + BigInt(line.deliveryFee) + BigInt(line.depositTotal);

  return (
    <div className="flex flex-col gap-6">
      <Card>
        <CardContent className="flex flex-col gap-3 py-4">
          <div className="flex items-start justify-between gap-4">
            <div>
              <Link href={`/items/${line.itemSlug}`} className="font-medium hover:underline">
                {line.itemName}
              </Link>
              <p className="text-xs text-muted-foreground">
                {line.renterName}
                {line.renterPhone ? ` · ${line.renterPhone}` : ""} · {line.qty} unit
              </p>
              <p className="text-xs text-muted-foreground">
                {formatJakarta(new Date(line.periodStart))} → {formatJakarta(new Date(line.periodEnd))}
              </p>
            </div>
            <div className="flex flex-col items-end gap-1">
              <OrderStatusBadge status={line.status} />
              <span className="text-sm font-semibold">{formatRupiah(lineTotal)}</span>
            </div>
          </div>

          {line.destination && (
            <div className="border-t border-border pt-3 text-xs text-muted-foreground">
              <p className="font-medium text-foreground">Alamat pengiriman</p>
              <p>
                {line.destination.label} — {line.destination.fullAddress}, {line.destination.city},{" "}
                {line.destination.province} {line.destination.postalCode}
              </p>
            </div>
          )}

          {/*
            Audit U1.15 — the countdown used to stand alone here too, on a page whose only
            dispute affordance was the clock itself. `DisputePanel` carries both.
          */}
          <DisputePanel
            orderLineId={line.id}
            status={line.status}
            disputeWindowEndsAt={line.disputeWindowEndsAt}
            dispute={line.dispute}
            depositSettlement={line.depositSettlement}
          />

          <RescheduleDecision orderLineId={line.id} request={line.rescheduleRequest} />

          <RenterReviewPanel
            orderLineId={line.id}
            status={line.status}
            settledAt={line.settledAt}
            existingReview={line.renterReview}
          />
        </CardContent>
      </Card>

      <div className="flex flex-wrap gap-2">
        {line.status === "awaitingConfirmation" && (
          <>
            <GuideAnchor id="order.vendor-confirmed-forfeiture" inline>
              <Button disabled={pending} onClick={() => run(() => confirmOrderAction(line.id), "Pesanan dikonfirmasi.")}>
                Konfirmasi
              </Button>
            </GuideAnchor>
            <Button
              variant="destructive"
              disabled={pending}
              onClick={() => run(() => declineOrderAction(line.id), "Pesanan ditolak, refund 100% diproses.")}
            >
              Tolak
            </Button>
          </>
        )}

        {line.status === "waitingForPickup" && (
          <Button disabled={pending} onClick={() => run(() => leaveStoreAction(line.id), "Item diserahkan ke penyewa.")}>
            Serahkan ke penyewa
          </Button>
        )}

        {line.status === "waitingForDelivery" && (
          <Button disabled={pending} onClick={() => run(() => dispatchAction(line.id), "Item dikirim ke kurir.")}>
            Kirim via kurir
          </Button>
        )}

        {line.status === "outForDelivery" && line.shipments.length === 0 && (
          <Button
            disabled={pending}
            onClick={() => run(() => retryDispatchAction(line.id), "Pengiriman berhasil dibuat.")}
          >
            Coba kirim lagi
          </Button>
        )}

        {line.status === "renting" && (
          <GuideAnchor id="order.two-phase-settlement" inline>
            <Button
              disabled={pending}
              onClick={() => run(() => inspectAndFinishAction(line.id), "Item diperiksa, jendela sengketa dibuka.")}
            >
              Periksa & selesaikan
            </Button>
          </GuideAnchor>
        )}
      </div>

      {line.shipments.length > 0 && (
        <div className="flex flex-col gap-2">
          <h2 className="text-sm font-medium">Pelacakan pengiriman</h2>
          {line.shipments.map((shipment) => (
            <Card key={shipment.id}>
              <CardContent className="flex flex-col gap-1 py-3 text-xs">
                <div className="flex items-center gap-2">
                  <Badge variant="outline">{SHIPMENT_STATUS_LABEL[shipment.status] ?? shipment.status}</Badge>
                  {shipment.providerReference && (
                    <span className="text-muted-foreground">Ref: {shipment.providerReference}</span>
                  )}
                </div>
                {shipment.history.length > 0 && (
                  <ol className="flex flex-col gap-0.5 pl-3 text-muted-foreground">
                    {shipment.history.map((entry, index) => (
                      <li key={index}>
                        {formatJakarta(new Date(entry.createdAt))} — {SHIPMENT_STATUS_LABEL[entry.toStatus] ?? entry.toStatus}
                      </li>
                    ))}
                  </ol>
                )}
              </CardContent>
            </Card>
          ))}
        </div>
      )}

      {line.statusHistory.length > 0 && (
        <details className="text-xs text-muted-foreground">
          <summary className="cursor-pointer select-none">Riwayat status</summary>
          <ol className="mt-2 flex flex-col gap-0.5 pl-3">
            {line.statusHistory.map((entry, index) => (
              <li key={index}>
                {formatJakarta(new Date(entry.createdAt))} — {ORDER_STATUS_LABEL[entry.toStatus] ?? entry.toStatus}
              </li>
            ))}
          </ol>
        </details>
      )}
    </div>
  );
}
