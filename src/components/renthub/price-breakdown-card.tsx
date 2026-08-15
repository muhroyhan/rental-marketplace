import { formatRupiah } from "@/lib/money";
import type { Rupiah } from "@/lib/money";

export type PriceBreakdownRow = { label: string; amount: Rupiah; muted?: boolean };

/**
 * Renders an already-computed breakdown. Never computes one — pricing comes from
 * `pricing/policy.computeLinePricing` (via `cart.service.listCartLines`) or from a frozen
 * order-line snapshot, so the UI cannot drift from what the ledger recorded.
 */
export function PriceBreakdownCard({
  rows,
  total,
  totalLabel = "Total",
}: {
  rows: PriceBreakdownRow[];
  total: Rupiah;
  totalLabel?: string;
}) {
  return (
    <dl className="flex flex-col gap-2 rounded-xl bg-card p-4 text-sm ring-1 ring-foreground/10">
      {rows.map((row) => (
        <div key={row.label} className="flex items-center justify-between gap-4">
          <dt className={row.muted ? "text-muted-foreground" : undefined}>{row.label}</dt>
          <dd className={row.muted ? "text-muted-foreground" : undefined}>
            {row.amount < 0n ? `−${formatRupiah(-row.amount)}` : formatRupiah(row.amount)}
          </dd>
        </div>
      ))}
      <div className="mt-1 flex items-center justify-between gap-4 border-t border-border pt-3 font-semibold">
        <dt>{totalLabel}</dt>
        <dd>{formatRupiah(total)}</dd>
      </div>
    </dl>
  );
}
