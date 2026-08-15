"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
import type { rescheduleRequestStateEnum } from "@/db/schema/order";
import { formatRupiah } from "@/lib/money";
import { formatJakarta } from "@/lib/time";
import {
  decideRescheduleAction,
  requestRescheduleAction,
} from "@/components/renthub/reschedule-actions";

/**
 * Derived from the schema enum, not hand-listed. `import type` is erased at compile time, so
 * this costs the client bundle nothing — and a state added to `reschedule_request_state`
 * becomes a compile error in `STATE_LABEL` below instead of an unlabelled badge at runtime.
 * (Hand-listing it here first produced exactly that drift: a guessed `approved` that does
 * not exist, and a real `cancelled` that was missing.)
 */
export type RescheduleState = (typeof rescheduleRequestStateEnum)["enumValues"][number];

export type SerializedRescheduleRequest = {
  id: string;
  kind: "reschedule" | "extend";
  state: RescheduleState;
  requestedStart: string;
  requestedEnd: string;
  priceDelta: string;
  expiresAt: string;
  createdAt: string;
};

const STATE_LABEL: Record<RescheduleState, string> = {
  pending: "Menunggu persetujuan pemilik",
  awaitingPayment: "Disetujui — menunggu pembayaran selisih",
  applied: "Sudah diterapkan",
  declined: "Ditolak pemilik",
  cancelled: "Dibatalkan",
  expired: "Kedaluwarsa",
};

const STATE_VARIANT: Record<RescheduleState, "success" | "warning" | "destructive" | "outline"> = {
  pending: "warning",
  awaitingPayment: "warning",
  applied: "success",
  declined: "destructive",
  cancelled: "outline",
  expired: "outline",
};

const KIND_LABEL: Record<SerializedRescheduleRequest["kind"], string> = {
  reschedule: "Ganti tanggal",
  extend: "Perpanjang",
};

/** `datetime-local` gives `YYYY-MM-DDTHH:mm` with no zone; interpret it as local wall-clock. */
function toIso(value: string): string | null {
  if (!value) return null;
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString();
}

/**
 * Audit U1.6 — request a reschedule and see where it stands.
 *
 * `RESCHEDULABLE_STATUSES` and `EXTENDABLE_STATUSES` are mirrored here only to decide which
 * button to offer; the service re-checks both and is the authority. A status this component
 * gets wrong produces a refused action, never a wrong write.
 *
 * The status badge deliberately reads from `rescheduleRequest`, not from the line's own
 * status — decision record 0003 §1 chose to leave the line's status untouched while a
 * request is in flight, and named this exact consequence: "UI harus membaca 'menunggu
 * persetujuan reschedule' dari sumber kedua, bukan dari badge status."
 */
export function ReschedulePanel({
  orderLineId,
  orderId,
  status,
  periodStart,
  periodEnd,
  request,
  onChanged,
}: {
  orderLineId: string;
  orderId?: string;
  status: string;
  periodStart: string;
  periodEnd: string;
  request: SerializedRescheduleRequest | null;
  /**
   * The renter's order page keeps its own TanStack Query cache seeded via `initialData`
   * (decision record — see `order-detail-view.tsx`), so `router.refresh()` alone re-renders
   * the SERVER component tree but never reaches an already-mounted query's cached data.
   * `CancelLineDialog` already gets this right via `onCancelled`; this is the same wiring
   * for reschedule requests. Optional and additive — the vendor order-line page has no such
   * cache and keeps working from `router.refresh()` alone.
   */
  onChanged?: () => void;
}) {
  const router = useRouter();
  const [pending, setPending] = useState(false);
  const [showForm, setShowForm] = useState(false);
  const [start, setStart] = useState("");
  const [end, setEnd] = useState("");

  const canReschedule = ["awaitingConfirmation", "waitingForDelivery", "waitingForPickup"].includes(status);
  const canExtend = ["renting", "outForDelivery"].includes(status);
  const kind: "reschedule" | "extend" = canExtend ? "extend" : "reschedule";
  const live = request !== null && ["pending", "awaitingPayment"].includes(request.state);

  async function onSubmit() {
    const startIso = kind === "extend" ? periodStart : toIso(start);
    const endIso = toIso(end);
    if (!startIso || !endIso) {
      toast.error("Tanggal tujuan belum lengkap.");
      return;
    }

    setPending(true);
    const result = await requestRescheduleAction({
      orderLineId,
      orderId,
      kind,
      newPeriod: { start: startIso, end: endIso },
    });
    setPending(false);
    if (!result.ok) {
      toast.error(result.error.message);
      return;
    }

    const delta = BigInt(result.value.priceDelta);
    toast.success(
      delta > 0n
        ? `Permintaan dikirim. Selisih ${formatRupiah(delta)} dibayar setelah pemilik menyetujui.`
        : delta < 0n
          ? `Permintaan dikirim. Kelebihan ${formatRupiah(-delta)} dikreditkan ke Saldo Platform bila disetujui.`
          : "Permintaan dikirim tanpa selisih biaya.",
    );
    setShowForm(false);
    setStart("");
    setEnd("");
    router.refresh();
    onChanged?.();
  }

  if (!live && !canReschedule && !canExtend && request === null) return null;

  return (
    <div className="flex flex-col gap-3 border-t border-border pt-3">
      <div className="flex items-center justify-between gap-2">
        <h3 className="text-xs font-medium text-muted-foreground">Ubah jadwal</h3>
        {request && <Badge variant={STATE_VARIANT[request.state]}>{STATE_LABEL[request.state]}</Badge>}
      </div>

      {request && (
        <div className="rounded-lg border border-border p-2 text-xs">
          <p className="font-medium">
            {KIND_LABEL[request.kind]} · {formatJakarta(new Date(request.requestedStart))} →{" "}
            {formatJakarta(new Date(request.requestedEnd))}
          </p>
          <p className="text-muted-foreground">
            {BigInt(request.priceDelta) > 0n
              ? `Selisih tambahan ${formatRupiah(BigInt(request.priceDelta))}`
              : BigInt(request.priceDelta) < 0n
                ? `Kelebihan ${formatRupiah(-BigInt(request.priceDelta))} dikreditkan ke Saldo Platform`
                : "Tanpa selisih biaya"}
          </p>
          {live && (
            <p className="text-muted-foreground">
              Berlaku sampai {formatJakarta(new Date(request.expiresAt))}
            </p>
          )}
        </div>
      )}

      {!live && (canReschedule || canExtend) && (
        <div className="flex flex-col gap-2">
          {showForm ? (
            <>
              {kind === "reschedule" && (
                <label className="flex flex-col gap-1 text-xs">
                  Mulai sewa baru
                  <Input
                    type="datetime-local"
                    value={start}
                    onChange={(event) => setStart(event.target.value)}
                  />
                </label>
              )}
              <label className="flex flex-col gap-1 text-xs">
                {kind === "extend" ? "Perpanjang sampai" : "Selesai sewa baru"}
                <Input type="datetime-local" value={end} onChange={(event) => setEnd(event.target.value)} />
              </label>
              {kind === "extend" && (
                <p className="text-xs text-muted-foreground">
                  Tanggal mulai tetap {formatJakarta(new Date(periodStart))} — perpanjangan hanya
                  menggeser tanggal selesai.
                </p>
              )}
              <div className="flex gap-2">
                <Button size="sm" disabled={pending} onClick={onSubmit}>
                  {pending ? "Mengirim..." : "Kirim permintaan"}
                </Button>
                <Button size="sm" variant="ghost" disabled={pending} onClick={() => setShowForm(false)}>
                  Batal
                </Button>
              </div>
            </>
          ) : (
            <Button size="sm" variant="outline" className="w-fit" onClick={() => setShowForm(true)}>
              {kind === "extend" ? "Perpanjang sewa" : "Ubah tanggal"}
            </Button>
          )}
        </div>
      )}
    </div>
  );
}

/** The vendor half: approve or decline a request the renter already made. */
export function RescheduleDecision({
  orderLineId,
  request,
}: {
  orderLineId: string;
  request: SerializedRescheduleRequest | null;
}) {
  const router = useRouter();
  const [pending, setPending] = useState(false);

  if (!request || request.state !== "pending") {
    if (!request) return null;
    return (
      <div className="flex flex-col gap-2 border-t border-border pt-3">
        <h3 className="text-xs font-medium text-muted-foreground">Permintaan ubah jadwal</h3>
        <Badge variant={STATE_VARIANT[request.state]}>{STATE_LABEL[request.state]}</Badge>
      </div>
    );
  }

  async function decide(approve: boolean) {
    setPending(true);
    const result = await decideRescheduleAction({
      rescheduleRequestId: request!.id,
      approve,
      orderLineId,
    });
    setPending(false);
    if (!result.ok) {
      toast.error(result.error.message);
      return;
    }
    toast.success(approve ? "Permintaan disetujui." : "Permintaan ditolak.");
    router.refresh();
  }

  return (
    <div className="flex flex-col gap-2 border-t border-border pt-3">
      <h3 className="text-xs font-medium text-muted-foreground">Permintaan ubah jadwal</h3>
      <div className="rounded-lg border border-border p-2 text-xs">
        <p className="font-medium">
          {KIND_LABEL[request.kind]} · {formatJakarta(new Date(request.requestedStart))} →{" "}
          {formatJakarta(new Date(request.requestedEnd))}
        </p>
        <p className="text-muted-foreground">
          {BigInt(request.priceDelta) > 0n
            ? `Penyewa membayar tambahan ${formatRupiah(BigInt(request.priceDelta))} setelah Anda setujui`
            : BigInt(request.priceDelta) < 0n
              ? `Penyewa dikreditkan ${formatRupiah(-BigInt(request.priceDelta))}`
              : "Tanpa selisih biaya"}
        </p>
        <p className="text-muted-foreground">
          Kedaluwarsa {formatJakarta(new Date(request.expiresAt))}
        </p>
      </div>
      <div className="flex gap-2">
        <Button size="sm" disabled={pending} onClick={() => decide(true)}>
          {pending ? "Memproses..." : "Setujui"}
        </Button>
        <Button size="sm" variant="outline" disabled={pending} onClick={() => decide(false)}>
          Tolak
        </Button>
      </div>
    </div>
  );
}
