"use client";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent } from "@/components/ui/card";
import { CountdownTimer } from "@/components/renthub/countdown-timer";
import { formatRupiah } from "@/lib/money";
import { formatJakarta } from "@/lib/time";
import {
  addDisputeMessageAction,
  openDisputeAction,
  withdrawDisputeAction,
} from "@/components/renthub/dispute-actions";

export type SerializedDisputeMessage = {
  id: string;
  body: string;
  senderName: string;
  senderIsViewer: boolean;
  createdAt: string;
};

export type SerializedDispute = {
  id: string;
  state: "open" | "resolved" | "withdrawn";
  openedByRole: "renter" | "vendor";
  reason: string;
  claimAmount: string;
  createdAt: string;
  viewerRole: "renter" | "vendor";
  viewerOpenedIt: boolean;
  messages: SerializedDisputeMessage[];
};

/**
 * The committed split of ONE line's deposit (audit U1.13) — what `doResolveDispute` actually
 * posted, not a re-run of `computeDepositSplit`. `note` is the admin's resolution note,
 * deliberately absent from `PartyDisputeThread` (see that type's own comment) and surfaced
 * here instead, next to the numbers it explains.
 */
export type SerializedDepositSettlement = {
  depositToVendor: string;
  depositToRenter: string;
  vendorDeduction: string;
  unrecoveredVendorClaim: string;
  unrecoveredRenterClaim: string;
  note: string | null;
  createdAt: string;
};

const STATE_LABEL: Record<SerializedDispute["state"], string> = {
  open: "Sedang ditinjau",
  resolved: "Selesai",
  withdrawn: "Ditarik kembali",
};

const STATE_VARIANT: Record<SerializedDispute["state"], "warning" | "success" | "outline"> = {
  open: "warning",
  resolved: "success",
  withdrawn: "outline",
};

const ROLE_LABEL: Record<"renter" | "vendor", string> = {
  renter: "Penyewa",
  vendor: "Pemilik barang",
};

/**
 * The claim thread as one party sees it — used by BOTH the renter order page and the vendor
 * order-line page (audit U1.7).
 *
 * Before this, `/admin/disputes/[id]` was the only place a dispute could be read. The two
 * people actually in the dispute could open one through `/api/v1/disputes` and then never
 * see its state, the other side's replies, or the outcome.
 *
 * It also closes audit U1.15: the "jendela sengketa berakhir dalam …" countdown that both
 * order pages already rendered was a deadline for an action with no button anywhere in the
 * app. The countdown now sits on the button it was always counting down to.
 */
export function DisputePanel({
  orderLineId,
  orderId,
  status,
  disputeWindowEndsAt,
  dispute,
  depositSettlement,
  onChanged,
}: {
  orderLineId: string;
  /** Present on the renter page (revalidates `/orders/[orderId]`); absent on the vendor page. */
  orderId?: string;
  status: string;
  disputeWindowEndsAt: string | null;
  dispute: SerializedDispute | null;
  /** Only ever non-null when `dispute?.state === "resolved"` — the loader enforces that. */
  depositSettlement?: SerializedDepositSettlement | null;
  /**
   * The renter's order page keeps its own TanStack Query cache seeded via `initialData`, so
   * `router.refresh()` alone re-renders the SERVER component tree but never reaches an
   * already-mounted query's cached data. `CancelLineDialog` already gets this right via
   * `onCancelled`; this is the same wiring for dispute actions. Optional and additive — the
   * vendor order-line page has no such cache and keeps working from `router.refresh()` alone.
   */
  onChanged?: () => void;
}) {
  const router = useRouter();
  const [pending, setPending] = useState(false);
  const [showForm, setShowForm] = useState(false);
  const [reason, setReason] = useState("");
  const [claimAmount, setClaimAmount] = useState("");
  const [messageBody, setMessageBody] = useState("");

  /**
   * `Date.now()` during render is impure and would also make the server and client HTML
   * disagree. Same shape as `CountdownTimer`, which this sits next to: `null` until mounted,
   * then a ticker, so both switch from "open" to "closed" at the same moment.
   *
   * Before the first tick the window is treated as OPEN. The server only sends a deadline
   * for a line it still considers `returned`, and `doOpenDispute` re-checks the deadline
   * itself — so the worst case is a button that returns a clear `ConflictError`, not a
   * wrongly hidden one.
   */
  const [now, setNow] = useState<number | null>(null);
  useEffect(() => {
    const tick = () => setNow(Date.now());
    const immediate = setTimeout(tick, 0);
    const timer = setInterval(tick, 1000);
    return () => {
      clearTimeout(immediate);
      clearInterval(timer);
    };
  }, []);

  const windowOpen =
    disputeWindowEndsAt !== null &&
    (now === null || new Date(disputeWindowEndsAt).getTime() > now);
  const canOpen = dispute === null && status === "returned" && windowOpen;

  async function onOpen() {
    setPending(true);
    const result = await openDisputeAction({ orderLineId, orderId, reason, claimAmount });
    setPending(false);
    if (!result.ok) {
      toast.error(result.error.message);
      return;
    }
    setShowForm(false);
    setReason("");
    setClaimAmount("");
    toast.success("Sengketa diajukan. Admin akan meninjau.");
    router.refresh();
    onChanged?.();
  }

  async function onSendMessage() {
    if (!dispute) return;
    setPending(true);
    const result = await addDisputeMessageAction({
      disputeId: dispute.id,
      body: messageBody,
      orderId,
      orderLineId,
    });
    setPending(false);
    if (!result.ok) {
      toast.error(result.error.message);
      return;
    }
    setMessageBody("");
    router.refresh();
    onChanged?.();
  }

  async function onWithdraw() {
    if (!dispute) return;
    setPending(true);
    const result = await withdrawDisputeAction({ disputeId: dispute.id, orderId, orderLineId });
    setPending(false);
    if (!result.ok) {
      toast.error(result.error.message);
      return;
    }
    toast.success("Sengketa ditarik kembali.");
    router.refresh();
    onChanged?.();
  }

  if (!dispute && !canOpen) {
    // Nothing to show and nothing to do — don't draw an empty section on every order line.
    return null;
  }

  return (
    <div className="flex flex-col gap-3 border-t border-border pt-3">
      <div className="flex items-center justify-between gap-2">
        <h3 className="text-xs font-medium text-muted-foreground">Sengketa</h3>
        {dispute && <Badge variant={STATE_VARIANT[dispute.state]}>{STATE_LABEL[dispute.state]}</Badge>}
      </div>

      {dispute === null ? (
        <div className="flex flex-col gap-2">
          {disputeWindowEndsAt && (
            <p className="text-xs text-muted-foreground">
              Ada masalah dengan pesanan ini? Anda bisa mengajukan sengketa sampai{" "}
              <CountdownTimer deadline={disputeWindowEndsAt} /> lagi.
            </p>
          )}
          {showForm ? (
            <div className="flex flex-col gap-2">
              <Input
                placeholder="Jelaskan masalahnya (minimal 10 karakter)"
                value={reason}
                onChange={(event) => setReason(event.target.value)}
              />
              <Input
                inputMode="numeric"
                placeholder="Nilai klaim dalam rupiah (opsional)"
                value={claimAmount}
                onChange={(event) => setClaimAmount(event.target.value)}
              />
              <p className="text-xs text-muted-foreground">
                Admin yang memutuskan pembagiannya. Nilai klaim hanya usulan Anda.
              </p>
              <div className="flex gap-2">
                <Button size="sm" disabled={pending} onClick={onOpen}>
                  {pending ? "Mengirim..." : "Ajukan sengketa"}
                </Button>
                <Button size="sm" variant="ghost" disabled={pending} onClick={() => setShowForm(false)}>
                  Batal
                </Button>
              </div>
            </div>
          ) : (
            <Button size="sm" variant="outline" className="w-fit" onClick={() => setShowForm(true)}>
              Ajukan sengketa
            </Button>
          )}
        </div>
      ) : (
        <div className="flex flex-col gap-3">
          <Card>
            <CardContent className="flex flex-col gap-1 py-3 text-xs">
              <div className="flex items-center justify-between gap-2">
                <span className="font-medium">
                  Diajukan oleh {ROLE_LABEL[dispute.openedByRole]}
                  {dispute.viewerOpenedIt ? " (Anda)" : ""}
                </span>
                <span className="text-muted-foreground">{formatJakarta(new Date(dispute.createdAt))}</span>
              </div>
              <p className="text-muted-foreground">{dispute.reason}</p>
              {BigInt(dispute.claimAmount) > 0n && (
                <p className="text-muted-foreground">
                  Nilai klaim: {formatRupiah(BigInt(dispute.claimAmount))}
                </p>
              )}
            </CardContent>
          </Card>

          {dispute.messages.length > 0 && (
            <ol className="flex flex-col gap-2">
              {dispute.messages.map((message) => (
                <li
                  key={message.id}
                  className={`rounded-lg border border-border p-2 text-xs ${
                    message.senderIsViewer ? "bg-muted" : ""
                  }`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-medium">
                      {message.senderIsViewer ? "Anda" : message.senderName}
                    </span>
                    <span className="text-muted-foreground">
                      {formatJakarta(new Date(message.createdAt))}
                    </span>
                  </div>
                  <p className="text-muted-foreground">{message.body}</p>
                </li>
              ))}
            </ol>
          )}

          {dispute.state === "open" ? (
            <div className="flex flex-col gap-2">
              <Input
                placeholder="Tulis pesan untuk pihak lain dan admin"
                value={messageBody}
                onChange={(event) => setMessageBody(event.target.value)}
              />
              <div className="flex gap-2">
                <Button size="sm" disabled={pending || messageBody.trim() === ""} onClick={onSendMessage}>
                  {pending ? "Mengirim..." : "Kirim pesan"}
                </Button>
                {/* Only the opener may withdraw — the service enforces it; the UI just does
                    not offer a button that would always be refused. */}
                {dispute.viewerOpenedIt && (
                  <Button size="sm" variant="ghost" disabled={pending} onClick={onWithdraw}>
                    Tarik sengketa
                  </Button>
                )}
              </div>
            </div>
          ) : (
            <p className="text-xs text-muted-foreground">
              Sengketa ini sudah ditutup, jadi tidak bisa menerima pesan baru.
            </p>
          )}

          {/*
            Audit U1.13 — before this, the only place either side's deposit split was ever
            shown was `/admin/deposits`. A renter or vendor whose claim resolved learned only
            that it said "Selesai"; the rupiah itself was invisible to them.
          */}
          {dispute.state === "resolved" && depositSettlement && (
            <Card>
              <CardContent className="flex flex-col gap-1 py-3 text-xs">
                <p className="font-medium">Rincian pembagian deposit</p>
                <div className="grid grid-cols-2 gap-1 text-muted-foreground">
                  <span>Ke pemilik barang: {formatRupiah(BigInt(depositSettlement.depositToVendor))}</span>
                  <span>Ke penyewa: {formatRupiah(BigInt(depositSettlement.depositToRenter))}</span>
                  {BigInt(depositSettlement.vendorDeduction) > 0n && (
                    <span>
                      Potongan dari dana pemilik: {formatRupiah(BigInt(depositSettlement.vendorDeduction))}
                    </span>
                  )}
                </div>
                {(BigInt(depositSettlement.unrecoveredVendorClaim) > 0n ||
                  BigInt(depositSettlement.unrecoveredRenterClaim) > 0n) && (
                  <p className="text-destructive">
                    Tidak tertutupi sepenuhnya: pemilik barang{" "}
                    {formatRupiah(BigInt(depositSettlement.unrecoveredVendorClaim))}, penyewa{" "}
                    {formatRupiah(BigInt(depositSettlement.unrecoveredRenterClaim))}
                  </p>
                )}
                {depositSettlement.note && (
                  <p className="text-muted-foreground">Catatan admin: {depositSettlement.note}</p>
                )}
              </CardContent>
            </Card>
          )}
        </div>
      )}
    </div>
  );
}
