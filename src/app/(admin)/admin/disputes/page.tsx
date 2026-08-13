import type { Metadata } from "next";
import Link from "next/link";
import { db } from "@/db/client";
import { requireRole } from "@/lib/session";
import { listDisputesForAdmin } from "@/modules/dispute/service";
import { EmptyState } from "@/components/renthub/empty-state";
import { Card, CardContent } from "@/components/ui/card";
import { formatRupiah } from "@/lib/money";
import { formatJakarta } from "@/lib/time";

export const metadata: Metadata = {
  title: "Resolution Center — Admin RentHub",
  robots: { index: false, follow: false },
};

const STATES = [
  { value: "open", label: "Terbuka" },
  { value: "resolved", label: "Selesai" },
  { value: "withdrawn", label: "Ditarik" },
] as const;

export default async function AdminDisputesPage({
  searchParams,
}: {
  searchParams: Promise<{ state?: string }>;
}) {
  await requireRole("admin");
  const { state } = await searchParams;
  const activeState = STATES.some((s) => s.value === state)
    ? (state as (typeof STATES)[number]["value"])
    : "open";

  const disputes = await listDisputesForAdmin(db, { state: activeState });

  return (
    <div className="flex flex-col gap-6">
      <div>
        <h1 className="text-2xl font-semibold">Resolution Center</h1>
        <p className="text-sm text-muted-foreground">
          §7.2 — klaim atas barang yang sudah dikembalikan. Memutuskan dispute memindahkan uang dan
          tercatat di <Link href="/admin/audit-log" className="text-primary hover:underline">Audit Log</Link>.
        </p>
      </div>

      <nav className="flex gap-2 text-sm">
        {STATES.map((option) => (
          <Link
            key={option.value}
            href={`/admin/disputes?state=${option.value}`}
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

      {disputes.length === 0 ? (
        <EmptyState
          title={activeState === "open" ? "Tidak ada dispute terbuka" : "Belum ada dispute di status ini"}
        />
      ) : (
        <div className="flex flex-col gap-2">
          {disputes.map((row) => (
            <Card key={row.id}>
              <CardContent className="flex flex-col gap-2 py-3 text-sm">
                <div className="flex items-start justify-between gap-3">
                  <Link
                    href={`/admin/disputes/${row.id}`}
                    className="font-medium text-primary hover:underline"
                  >
                    {row.itemName}
                  </Link>
                  <span className="shrink-0 text-xs text-muted-foreground">
                    {formatJakarta(row.createdAt)}
                  </span>
                </div>
                <p className="text-xs text-muted-foreground">
                  {row.storeName} · dibuka oleh {row.openedByRole === "vendor" ? "vendor" : "renter"}
                  {row.claimAmount > 0n && <> · klaim {formatRupiah(row.claimAmount)}</>}
                </p>
                <p className="line-clamp-2 text-xs">{row.reason}</p>
              </CardContent>
            </Card>
          ))}
        </div>
      )}
    </div>
  );
}
