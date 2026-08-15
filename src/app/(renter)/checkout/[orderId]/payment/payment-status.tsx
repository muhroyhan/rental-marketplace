"use client";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { useQuery } from "@tanstack/react-query";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { CountdownTimer } from "@/components/renthub/countdown-timer";
import { formatRupiah } from "@/lib/money";
import { getPaymentStatusAction, retryPaymentAction, type PaymentStatus } from "../../actions";

/** Terminal states end the poll — there is nothing left to wait for. */
const TERMINAL: PaymentStatus["state"][] = ["succeeded", "failed", "cancelled", "expired"];

const STATE_LABEL: Record<PaymentStatus["state"], string> = {
  pending: "Menunggu pembayaran",
  awaiting_gateway: "Menunggu konfirmasi pembayaran",
  succeeded: "Pembayaran berhasil",
  failed: "Pembayaran gagal",
  cancelled: "Pembayaran dibatalkan",
  expired: "Batas waktu pembayaran habis",
};

export function PaymentStatusPanel({
  orderId,
  paymentIntentId: initialIntentId,
  initialState,
  amount,
  expiresAt,
}: {
  orderId: string;
  paymentIntentId: string;
  initialState: PaymentStatus["state"];
  amount: string;
  expiresAt: string;
}) {
  const router = useRouter();
  const [intentId, setIntentId] = useState(initialIntentId);
  const [pending, setPending] = useState(false);

  const { data } = useQuery({
    queryKey: ["payment-status", orderId, intentId],
    queryFn: async () => {
      const result = await getPaymentStatusAction({ orderId, paymentIntentId: intentId });
      if (!result.ok) throw new Error(result.error.message);
      return result.value;
    },
    // UI plan §6: 4s while in flight, stop once the state can no longer change. There is no
    // websocket/SSE infrastructure and none is warranted for one screen.
    refetchInterval: (query) =>
      query.state.data && TERMINAL.includes(query.state.data.state) ? false : 4_000,
  });

  const state = data?.state ?? initialState;
  const isTerminal = TERMINAL.includes(state);

  useEffect(() => {
    if (state === "succeeded") {
      toast.success("Pembayaran diterima.");
      router.push(`/orders/${orderId}`);
    }
  }, [state, orderId, router]);

  async function onRetry() {
    setPending(true);
    try {
      const result = await retryPaymentAction(orderId);
      if (!result.ok) {
        toast.error(result.error.message);
        return;
      }
      // Re-point the poll at the replacement intent; the old one is now `cancelled`.
      setIntentId(result.value.paymentIntentId);
      toast.success("Payment intent baru dibuat.");
      router.refresh();
    } catch {
      toast.error("Gagal menghubungi server. Coba lagi.");
    } finally {
      setPending(false);
    }
  }

  return (
    <div className="flex flex-col gap-4 rounded-xl bg-card p-6 ring-1 ring-foreground/10">
      <div className="flex items-center justify-between gap-4">
        <span className="text-sm text-muted-foreground">Status</span>
        <Badge
          variant={
            state === "succeeded" ? "success" : isTerminal ? "destructive" : "warning"
          }
        >
          {STATE_LABEL[state]}
        </Badge>
      </div>

      <div className="flex items-center justify-between gap-4">
        <span className="text-sm text-muted-foreground">Jumlah</span>
        <span className="font-semibold">{formatRupiah(BigInt(amount))}</span>
      </div>

      {!isTerminal && (
        <div className="flex items-center justify-between gap-4">
          <span className="text-sm text-muted-foreground">Batas waktu</span>
          <CountdownTimer deadline={expiresAt} />
        </div>
      )}

      {!isTerminal && (
        <p className="text-sm text-muted-foreground">
          Halaman ini otomatis memantau status setiap 4 detik.
        </p>
      )}

      {(state === "failed" || state === "cancelled" || state === "expired") && (
        <div className="flex flex-col gap-2">
          <p className="text-sm text-muted-foreground">
            {state === "expired"
              ? "Batas waktu pembayaran sudah lewat."
              : "Pembayaran tidak selesai."}{" "}
            Anda bisa mencoba membayar lagi selama pesanan belum dibatalkan.
          </p>
          <Button className="w-fit" disabled={pending} onClick={onRetry}>
            {pending ? "Memproses..." : "Bayar lagi"}
          </Button>
        </div>
      )}
    </div>
  );
}
