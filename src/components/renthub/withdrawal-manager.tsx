"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import Link from "next/link";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent } from "@/components/ui/card";
import { EmptyState } from "@/components/renthub/empty-state";
import { GuideAnchor } from "@/components/guide/guide-anchor";
import type { withdrawalStateEnum } from "@/db/schema/withdrawal";
import { formatRupiah } from "@/lib/money";
import { formatJakarta } from "@/lib/time";
import { requestWithdrawalAction } from "@/components/renthub/withdrawal-actions";

/** Same schema-derived-enum reasoning as `reschedule-panel.tsx`: `import type` is erased. */
type WithdrawalState = (typeof withdrawalStateEnum)["enumValues"][number];

const STATE_LABEL: Record<WithdrawalState, string> = {
  pending: "Menunggu diproses",
  processing: "Sedang ditransfer",
  paid: "Sudah ditransfer",
  failed: "Gagal",
  cancelled: "Dibatalkan",
};

const STATE_VARIANT: Record<WithdrawalState, "success" | "warning" | "destructive" | "outline"> = {
  pending: "warning",
  processing: "warning",
  paid: "success",
  failed: "destructive",
  cancelled: "outline",
};

export type SerializedWithdrawalHistory = {
  id: string;
  fromState: WithdrawalState | null;
  toState: WithdrawalState;
  reason: string | null;
  createdAt: string;
};

export type SerializedWithdrawal = {
  id: string;
  state: WithdrawalState;
  amount: string;
  bankName: string;
  accountNumber: string;
  accountHolderName: string;
  providerReference: string | null;
  failureReason: string | null;
  dispatchedAt: string | null;
  settledAt: string | null;
  createdAt: string;
  history: SerializedWithdrawalHistory[];
};

export type BankOption = { id: string; label: string };

/**
 * Withdrawal request + full history (audit U1.8/U1.16).
 *
 * Before this, `requestWithdrawal` was reachable only through `/api/v1/withdrawals` and
 * `listWithdrawals`/`listWithdrawalHistory`/`getWithdrawal` had no caller at all — a vendor
 * saw "Saldo tersedia" on their dashboard with no way to move it, and nobody outside
 * `/admin/withdrawals` could see why a transfer had failed.
 *
 * `failureReason` is rendered verbatim and the whole transition trail with it, rather than
 * a one-word status. When a payout fails the reason is the only thing that tells the user
 * whether to fix their account number or wait — collapsing it into "Gagal" is what made the
 * admin the only person who could answer that.
 */
export function WithdrawalManager({
  scope,
  scopeId,
  availableBalance,
  reservedBalance,
  bankAccounts,
  withdrawals,
  hasBlockingDebt,
}: {
  scope: "renter" | "vendor";
  scopeId: string;
  availableBalance: string;
  reservedBalance: string;
  bankAccounts: BankOption[];
  withdrawals: SerializedWithdrawal[];
  hasBlockingDebt: boolean;
}) {
  const router = useRouter();
  const [pending, setPending] = useState(false);
  const [amount, setAmount] = useState("");
  const [bankInfoId, setBankInfoId] = useState(bankAccounts[0]?.id ?? "");

  const available = BigInt(availableBalance);
  const reserved = BigInt(reservedBalance);
  const inFlight = withdrawals.some((row) => row.state === "pending" || row.state === "processing");

  async function onSubmit() {
    setPending(true);
    const result = await requestWithdrawalAction({ scope, scopeId, amount, bankInfoId });
    setPending(false);
    if (!result.ok) {
      toast.error(result.error.message);
      return;
    }
    setAmount("");
    toast.success(`Penarikan ${formatRupiah(BigInt(result.value.amount))} diajukan.`);
    router.refresh();
  }

  return (
    <div className="flex flex-col gap-6">
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
        <Card>
          <CardContent className="flex flex-col gap-1 py-4">
            <span className="text-sm text-muted-foreground">Saldo bisa ditarik</span>
            <span className="text-xl font-semibold">{formatRupiah(available)}</span>
          </CardContent>
        </Card>
        <Card>
          <CardContent className="flex flex-col gap-1 py-4">
            <span className="text-sm text-muted-foreground">Sedang ditarik</span>
            <span className="text-xl font-semibold">{formatRupiah(reserved)}</span>
            <span className="text-xs text-muted-foreground">
              Sudah dipindahkan dari saldo, menunggu konfirmasi transfer
            </span>
          </CardContent>
        </Card>
      </div>

      <Card>
        <CardContent className="flex flex-col gap-3 py-6">
          <h2 className="text-base font-semibold">Ajukan penarikan</h2>

          {hasBlockingDebt ? (
            <p className="text-sm text-destructive">
              Masih ada tagihan tertunggak di akun Anda. Lunasi dulu lewat checkout berikutnya
              sebelum bisa menarik dana.
            </p>
          ) : bankAccounts.length === 0 ? (
            <p className="text-sm text-muted-foreground">
              Belum ada rekening tujuan.{" "}
              <Link href="/account/bank-accounts" className="text-primary underline underline-offset-4">
                Tambahkan rekening
              </Link>{" "}
              dulu.
            </p>
          ) : inFlight ? (
            // Mirrors `withdrawal_one_in_flight`. The index is the real guard; this only
            // avoids offering a button whose every press would be refused.
            <p className="text-sm text-muted-foreground">
              Masih ada penarikan yang sedang diproses. Tunggu sampai selesai sebelum mengajukan
              yang berikutnya.
            </p>
          ) : available <= 0n ? (
            <p className="text-sm text-muted-foreground">Belum ada saldo yang bisa ditarik.</p>
          ) : (
            <div className="flex flex-col gap-3">
              <label className="flex flex-col gap-1 text-sm">
                Jumlah (maks. {formatRupiah(available)})
                <Input
                  inputMode="numeric"
                  placeholder="100000"
                  value={amount}
                  onChange={(event) => setAmount(event.target.value)}
                />
              </label>
              <label className="flex flex-col gap-1 text-sm">
                Rekening tujuan
                <select
                  className="h-9 rounded-lg border border-input bg-transparent px-3 text-sm outline-none focus-visible:border-ring"
                  value={bankInfoId}
                  onChange={(event) => setBankInfoId(event.target.value)}
                >
                  {bankAccounts.map((account) => (
                    <option key={account.id} value={account.id}>
                      {account.label}
                    </option>
                  ))}
                </select>
              </label>
              {/*
                Guide-scoped to vendor only (G5): this component also renders at
                `/account/withdrawals` for renters, and `withdrawal.balance-check-write`'s
                citations are specifically about the vendor/admin-facing payout path — showing
                it there would be a correct-sounding callout in the wrong context.
              */}
              {scope === "vendor" ? (
                <GuideAnchor id="withdrawal.balance-check-write">
                  <Button className="w-fit" disabled={pending || amount.trim() === ""} onClick={onSubmit}>
                    {pending ? "Mengajukan..." : "Ajukan penarikan"}
                  </Button>
                </GuideAnchor>
              ) : (
                <Button className="w-fit" disabled={pending || amount.trim() === ""} onClick={onSubmit}>
                  {pending ? "Mengajukan..." : "Ajukan penarikan"}
                </Button>
              )}
            </div>
          )}
        </CardContent>
      </Card>

      <div className="flex flex-col gap-3">
        <h2 className="text-base font-semibold">Riwayat penarikan</h2>
        {withdrawals.length === 0 ? (
          <EmptyState title="Belum ada penarikan" />
        ) : (
          withdrawals.map((row) => (
            <Card key={row.id}>
              <CardContent className="flex flex-col gap-2 py-4 text-sm">
                <div className="flex items-start justify-between gap-4">
                  <div>
                    <p className="font-semibold">{formatRupiah(BigInt(row.amount))}</p>
                    <p className="text-xs text-muted-foreground">
                      {row.bankName} · {row.accountNumber} · a.n. {row.accountHolderName}
                    </p>
                    <p className="text-xs text-muted-foreground">
                      Diajukan {formatJakarta(new Date(row.createdAt))}
                    </p>
                  </div>
                  <Badge variant={STATE_VARIANT[row.state]}>
                    {STATE_LABEL[row.state]}
                  </Badge>
                </div>

                {row.failureReason && (
                  <p className="rounded-lg border border-destructive/40 bg-destructive/10 p-2 text-xs text-destructive">
                    Alasan gagal: {row.failureReason}
                  </p>
                )}

                {row.providerReference && (
                  <p className="text-xs text-muted-foreground">Referensi: {row.providerReference}</p>
                )}
                {row.settledAt && (
                  <p className="text-xs text-muted-foreground">
                    Selesai {formatJakarta(new Date(row.settledAt))}
                  </p>
                )}

                {row.history.length > 0 && (
                  <details className="text-xs text-muted-foreground">
                    <summary className="cursor-pointer select-none">Riwayat status</summary>
                    <ol className="mt-2 flex flex-col gap-0.5 pl-3">
                      {row.history.map((entry) => (
                        <li key={entry.id}>
                          {formatJakarta(new Date(entry.createdAt))} — {STATE_LABEL[entry.toState]}
                          {entry.reason ? ` (${entry.reason})` : ""}
                        </li>
                      ))}
                    </ol>
                  </details>
                )}
              </CardContent>
            </Card>
          ))
        )}
      </div>
    </div>
  );
}
