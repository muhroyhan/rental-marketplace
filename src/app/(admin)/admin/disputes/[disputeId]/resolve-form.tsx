"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Card, CardContent } from "@/components/ui/card";
import { GuideAnchor } from "@/components/guide/guide-anchor";
import {
  previewDisputeSplitAction,
  resolveDisputeAction,
  type PreviewSplitResult,
} from "../actions";

function rupiah(value: string): string {
  return new Intl.NumberFormat("id-ID", {
    style: "currency",
    currency: "IDR",
    maximumFractionDigits: 0,
  }).format(BigInt(value));
}

/**
 * Review Q1.3 — the admin must see the real split before committing.
 *
 * Submit is deliberately gated behind a preview. `computeDepositSplit` clamps each award to
 * its funding source and books the rest as `unrecovered*`, so a mistyped extra zero used to
 * commit silently as a smaller payout. The preview runs the same maths on the same live
 * balances, and an award that cannot be funded gets an explicit acknowledgement step rather
 * than a quiet truncation.
 */
export function ResolveForm({ disputeId }: { disputeId: string }) {
  const router = useRouter();
  const [awardToVendor, setAwardToVendor] = useState("0");
  const [awardToRenter, setAwardToRenter] = useState("0");
  const [note, setNote] = useState("");
  const [preview, setPreview] = useState<PreviewSplitResult | null>(null);
  const [acknowledged, setAcknowledged] = useState(false);
  const [pending, setPending] = useState(false);

  /** Any edit invalidates the preview — never let a stale number authorise a new amount. */
  function edit(setter: (value: string) => void) {
    return (value: string) => {
      setter(value);
      setPreview(null);
      setAcknowledged(false);
    };
  }

  async function runPreview() {
    setPending(true);
    const result = await previewDisputeSplitAction({ disputeId, awardToVendor, awardToRenter });
    setPending(false);
    if (!result.ok) {
      toast.error(result.error.message);
      return;
    }
    setPreview(result.value);
  }

  const shortfall =
    preview !== null &&
    (BigInt(preview.unrecoveredVendorClaim) > 0n || BigInt(preview.unrecoveredRenterClaim) > 0n);

  async function submit() {
    if (!preview) return;
    setPending(true);
    const result = await resolveDisputeAction({ disputeId, awardToVendor, awardToRenter, note });
    setPending(false);
    if (!result.ok) {
      toast.error(result.error.message);
      return;
    }
    toast.success("Dispute diselesaikan.");
    router.push("/admin/disputes");
    router.refresh();
  }

  return (
    <div className="flex flex-col gap-4">
      <h2 className="text-base font-semibold">Putuskan</h2>

      <GuideAnchor id="dispute.two-funding-sources">
        <div className="flex flex-wrap gap-3">
          <div className="flex flex-col gap-1">
            <label htmlFor="awardToVendor" className="text-xs text-muted-foreground">
              Ganti rugi ke vendor (dari deposit)
            </label>
            <Input
              id="awardToVendor"
              inputMode="numeric"
              value={awardToVendor}
              onChange={(e) => edit(setAwardToVendor)(e.target.value)}
              className="w-52"
            />
          </div>
          <div className="flex flex-col gap-1">
            <label htmlFor="awardToRenter" className="text-xs text-muted-foreground">
              Kompensasi ke renter (dari uang vendor)
            </label>
            <Input
              id="awardToRenter"
              inputMode="numeric"
              value={awardToRenter}
              onChange={(e) => edit(setAwardToRenter)(e.target.value)}
              className="w-52"
            />
          </div>
          <div className="flex flex-1 flex-col gap-1">
            <label htmlFor="note" className="text-xs text-muted-foreground">
              Catatan
            </label>
            <Input id="note" value={note} onChange={(e) => setNote(e.target.value)} />
          </div>
        </div>
      </GuideAnchor>

      <div className="flex flex-wrap items-center gap-2">
        <Button type="button" variant="outline" disabled={pending} onClick={runPreview}>
          {pending && !preview ? "Menghitung..." : "Lihat perhitungan"}
        </Button>
        <GuideAnchor id="dispute.settles-line-directly" inline>
          <Button type="button" disabled={pending || !preview || (shortfall && !acknowledged)} onClick={submit}>
            {pending && preview ? "Memproses..." : "Selesaikan dispute"}
          </Button>
        </GuideAnchor>
        {!preview && (
          <span className="text-xs text-muted-foreground">
            Lihat perhitungan dulu — nominal di atas batas dana akan dipotong otomatis.
          </span>
        )}
      </div>

      {preview && (
        <Card>
          <CardContent className="flex flex-col gap-3 py-4 text-sm">
            <div className="grid grid-cols-2 gap-2 text-xs">
              <span className="text-muted-foreground">Deposit tertahan</span>
              <span className="text-right font-medium">{rupiah(preview.depositHeld)}</span>
              <span className="text-muted-foreground">Uang vendor untuk line ini</span>
              <span className="text-right font-medium">{rupiah(preview.vendorReleasable)}</span>
            </div>

            <div className="border-t border-border pt-3">
              <p className="mb-2 text-xs font-medium">Yang akan terjadi</p>
              <div className="grid grid-cols-2 gap-2 text-xs">
                <span className="text-muted-foreground">Deposit ke vendor</span>
                <span className="text-right font-medium">{rupiah(preview.depositToVendor)}</span>
                <span className="text-muted-foreground">Deposit kembali ke renter</span>
                <span className="text-right font-medium">{rupiah(preview.depositToRenter)}</span>
                <span className="text-muted-foreground">Potongan dari uang vendor</span>
                <span className="text-right font-medium">{rupiah(preview.vendorDeduction)}</span>
                <span className="text-muted-foreground">Vendor terima bersih</span>
                <span className="text-right font-medium">{rupiah(preview.vendorReleasedNet)}</span>
              </div>
            </div>

            {shortfall && (
              <div className="flex flex-col gap-2 rounded-lg border border-destructive/40 bg-destructive/5 p-3">
                <p className="text-xs font-medium text-destructive">
                  Sebagian keputusan tidak bisa didanai
                </p>
                {BigInt(preview.unrecoveredVendorClaim) > 0n && (
                  <p className="text-xs">
                    Klaim vendor melebihi deposit sebesar {rupiah(preview.unrecoveredVendorClaim)} — tidak
                    akan dibayarkan, hanya dicatat.
                  </p>
                )}
                {BigInt(preview.unrecoveredRenterClaim) > 0n && (
                  <p className="text-xs">
                    Kompensasi renter melebihi uang vendor sebesar {rupiah(preview.unrecoveredRenterClaim)}{" "}
                    — tidak akan dibayarkan, hanya dicatat.
                  </p>
                )}
                <label className="flex items-center gap-2 text-xs">
                  <input
                    type="checkbox"
                    checked={acknowledged}
                    onChange={(e) => setAcknowledged(e.target.checked)}
                  />
                  Saya paham selisihnya tidak tertutupi
                </label>
              </div>
            )}
          </CardContent>
        </Card>
      )}
    </div>
  );
}
