"use client";

import { useState } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import { formatRupiah } from "@/lib/money";
import { previewRefundAction, cancelLineAction } from "../actions";
import type { RefundBreakdown } from "@/modules/refund/policy";

export function CancelLineDialog({
  orderId,
  orderLineId,
  itemName,
  onCancelled,
}: {
  orderId: string;
  orderLineId: string;
  itemName: string;
  onCancelled: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [loadingPreview, setLoadingPreview] = useState(false);
  const [preview, setPreview] = useState<RefundBreakdown | null>(null);
  const [confirming, setConfirming] = useState(false);

  async function handleOpenChange(next: boolean) {
    setOpen(next);
    if (!next) {
      setPreview(null);
      return;
    }
    setLoadingPreview(true);
    const result = await previewRefundAction(orderLineId);
    setLoadingPreview(false);
    if (!result.ok) {
      toast.error(result.error.message);
      setOpen(false);
      return;
    }
    setPreview(result.value);
  }

  async function handleConfirm() {
    setConfirming(true);
    const result = await cancelLineAction(orderId, orderLineId);
    setConfirming(false);
    if (!result.ok) {
      toast.error(result.error.message);
      return;
    }
    toast.success(
      BigInt(result.value.refunded) > 0n
        ? `Dibatalkan. ${formatRupiah(BigInt(result.value.refunded))} dikembalikan ke Saldo Platform.`
        : "Dibatalkan.",
    );
    setOpen(false);
    onCancelled();
  }

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogTrigger render={<Button variant="outline" size="sm" />}>Batalkan</DialogTrigger>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Batalkan {itemName}?</DialogTitle>
          <DialogDescription>
            Pembatalan tidak dapat dibatalkan. Refund masuk ke Saldo Platform, bukan ke sumber
            pembayaran awal.
          </DialogDescription>
        </DialogHeader>

        {loadingPreview ? (
          <p className="text-sm text-muted-foreground">Menghitung refund...</p>
        ) : preview ? (
          <div className="flex flex-col gap-2 rounded-lg border border-border p-3 text-sm">
            <div className="flex justify-between">
              <span className="text-muted-foreground">Persentase refund sewa</span>
              <span>{preview.refundPercent}%</span>
            </div>
            <div className="flex justify-between">
              <span className="text-muted-foreground">Refund sewa</span>
              <span>{formatRupiah(preview.rentRefund)}</span>
            </div>
            <div className="flex justify-between">
              <span className="text-muted-foreground">Refund biaya layanan</span>
              <span>{formatRupiah(preview.renterFeeRefund)}</span>
            </div>
            <div className="flex justify-between">
              <span className="text-muted-foreground">Refund ongkir</span>
              <span>{formatRupiah(preview.deliveryRefund)}</span>
            </div>
            <div className="flex justify-between">
              <span className="text-muted-foreground">Refund deposit</span>
              <span>{formatRupiah(preview.depositRefund)}</span>
            </div>
            {preview.courierCancelFee > 0n && (
              <div className="flex justify-between text-destructive">
                <span>Biaya pembatalan kurir</span>
                <span>−{formatRupiah(preview.courierCancelFee)}</span>
              </div>
            )}
            <div className="flex justify-between font-semibold">
              <span>Total dikembalikan</span>
              <span>{formatRupiah(preview.total)}</span>
            </div>
          </div>
        ) : null}

        <DialogFooter>
          <Button
            variant="destructive"
            disabled={loadingPreview || confirming || !preview}
            onClick={handleConfirm}
          >
            {confirming ? "Membatalkan..." : "Ya, batalkan"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
