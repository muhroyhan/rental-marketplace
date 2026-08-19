"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { GuideAnchor } from "@/components/guide/guide-anchor";
import { failWithdrawalAction, markWithdrawalPaidAction } from "./actions";

/**
 * Both buttons are terminal and neither is reversible from this screen, so each asks once.
 * The failure path additionally requires a reason — it is written verbatim into
 * `withdrawal_request.failure_reason` and shown to the person whose money it is.
 */
export function WithdrawalActions({ withdrawalRequestId }: { withdrawalRequestId: string }) {
  const router = useRouter();
  const [pending, setPending] = useState(false);
  const [failing, setFailing] = useState(false);
  const [reason, setReason] = useState("");

  async function markPaid() {
    if (!confirm("Tandai penarikan ini sebagai SUDAH dibayar? Dana keluar dari platform.")) return;
    setPending(true);
    const result = await markWithdrawalPaidAction({ withdrawalRequestId });
    setPending(false);
    if (!result.ok) {
      toast.error(result.error.message);
      return;
    }
    toast.success("Penarikan ditandai lunas.");
    router.refresh();
  }

  async function submitFailure() {
    if (reason.trim() === "") {
      toast.error("Alasan wajib diisi");
      return;
    }
    setPending(true);
    const result = await failWithdrawalAction({ withdrawalRequestId, reason });
    setPending(false);
    if (!result.ok) {
      toast.error(result.error.message);
      return;
    }
    toast.success("Penarikan ditandai gagal — dana dikembalikan.");
    setFailing(false);
    setReason("");
    router.refresh();
  }

  return (
    <div className="flex flex-col gap-2">
      <GuideAnchor id="withdrawal.admin-actor-provenance">
        <div className="flex flex-wrap gap-2">
          <Button type="button" size="sm" disabled={pending} onClick={markPaid}>
            Tandai lunas
          </Button>
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={pending}
            onClick={() => setFailing((value) => !value)}
          >
            {failing ? "Batal" : "Tandai gagal"}
          </Button>
        </div>
      </GuideAnchor>

      {failing && (
        <div className="flex flex-wrap items-center gap-2">
          <Input
            placeholder="Alasan gagal (dilihat pemilik dana)"
            value={reason}
            onChange={(e) => setReason(e.target.value)}
            className="w-72"
          />
          <Button type="button" size="sm" variant="destructive" disabled={pending} onClick={submitFailure}>
            {pending ? "Memproses..." : "Konfirmasi gagal"}
          </Button>
        </div>
      )}
    </div>
  );
}
