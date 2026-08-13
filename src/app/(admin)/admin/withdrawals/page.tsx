import type { Metadata } from "next";
import Link from "next/link";
import { db } from "@/db/client";
import { requireRole } from "@/lib/session";
import { listWithdrawalsForAdmin } from "@/modules/withdrawal/service";
import { EmptyState } from "@/components/renthub/empty-state";
import { Card, CardContent } from "@/components/ui/card";
import { formatRupiah } from "@/lib/money";
import { formatJakarta } from "@/lib/time";
import { WithdrawalActions } from "./withdrawal-actions";

export const metadata: Metadata = {
  title: "Penarikan Dana — Admin RentHub",
  robots: { index: false, follow: false },
};

const STATES = [
  { value: "pending", label: "Pending" },
  { value: "processing", label: "Diproses" },
  { value: "paid", label: "Lunas" },
  { value: "failed", label: "Gagal" },
  { value: "cancelled", label: "Batal" },
] as const;

type WithdrawalState = (typeof STATES)[number]["value"];

export default async function AdminWithdrawalsPage({
  searchParams,
}: {
  searchParams: Promise<{ state?: string }>;
}) {
  await requireRole("admin");
  const { state } = await searchParams;
  const activeState = STATES.some((s) => s.value === state) ? (state as WithdrawalState) : "pending";

  const withdrawals = await listWithdrawalsForAdmin(db, { state: activeState });
  const actionable = activeState === "pending" || activeState === "processing";

  return (
    <div className="flex flex-col gap-6">
      <div>
        <h1 className="text-2xl font-semibold">Penarikan Dana</h1>
        <p className="text-sm text-muted-foreground">
          Konfirmasi manual setelah transfer dilakukan. Setiap aksi tercatat atas nama Anda di{" "}
          <Link href="/admin/audit-log" className="text-primary hover:underline">
            Audit Log
          </Link>
          .
        </p>
      </div>

      <nav className="flex flex-wrap gap-2 text-sm">
        {STATES.map((option) => (
          <Link
            key={option.value}
            href={`/admin/withdrawals?state=${option.value}`}
            className={
              option.value === activeState
                ? "rounded-lg bg-primary px-3 py-1.5 font-medium text-primary-foreground"
                : "rounded-lg border border-border px-3 py-1.5 hover:bg-muted"
            }
          >
            {option.label}
          </Link>
        ))}
      </nav>

      {withdrawals.length === 0 ? (
        <EmptyState title="Tidak ada penarikan di status ini" />
      ) : (
        <div className="flex flex-col gap-2">
          {withdrawals.map((row) => (
            <Card key={row.id}>
              <CardContent className="flex flex-col gap-3 py-3 text-sm">
                <div className="flex items-start justify-between gap-3">
                  <div>
                    <p className="font-medium">{formatRupiah(row.amount)}</p>
                    <p className="text-xs text-muted-foreground">
                      {row.scope === "vendor" ? "Vendor" : "Renter"} · {row.requestedByName}
                    </p>
                  </div>
                  <span className="shrink-0 text-xs text-muted-foreground">
                    {formatJakarta(row.createdAt)}
                  </span>
                </div>

                <div className="grid grid-cols-1 gap-1 text-xs text-muted-foreground sm:grid-cols-2">
                  <span>
                    Tujuan: {row.bankName} · {row.accountNumber} a/n {row.accountHolderName}
                  </span>
                  <span>Ref provider: {row.providerReference ?? "—"}</span>
                  {row.dispatchedAt && <span>Dikirim: {formatJakarta(row.dispatchedAt)}</span>}
                  {row.settledAt && <span>Selesai: {formatJakarta(row.settledAt)}</span>}
                </div>

                {row.failureReason && (
                  <p className="text-xs text-destructive">Alasan gagal: {row.failureReason}</p>
                )}

                {actionable && <WithdrawalActions withdrawalRequestId={row.id} />}
              </CardContent>
            </Card>
          ))}
        </div>
      )}
    </div>
  );
}
