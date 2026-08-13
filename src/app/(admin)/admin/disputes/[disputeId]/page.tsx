import type { Metadata } from "next";
import { notFound } from "next/navigation";
import Link from "next/link";
import { db } from "@/db/client";
import { requireRole } from "@/lib/session";
import { getDisputeForAdmin } from "@/modules/dispute/service";
import { Card, CardContent } from "@/components/ui/card";
import { formatRupiah } from "@/lib/money";
import { formatJakarta } from "@/lib/time";
import { ResolveForm } from "./resolve-form";

export const metadata: Metadata = {
  title: "Detail Dispute — Admin RentHub",
  robots: { index: false, follow: false },
};

export default async function AdminDisputeDetailPage({
  params,
}: {
  params: Promise<{ disputeId: string }>;
}) {
  await requireRole("admin");
  const { disputeId } = await params;

  const detail = await getDisputeForAdmin(db, disputeId);
  if (!detail) notFound();

  return (
    <div className="flex flex-col gap-6">
      <nav className="text-sm text-muted-foreground">
        <Link href="/admin/disputes" className="hover:underline">
          Resolution Center
        </Link>{" "}
        / <span>{detail.itemName}</span>
      </nav>

      <div>
        <h1 className="text-2xl font-semibold">{detail.itemName}</h1>
        <p className="text-sm text-muted-foreground">
          {detail.storeName} ·{" "}
          <Link href={`/admin/orders/${detail.orderId}`} className="text-primary hover:underline">
            lihat order
          </Link>
        </p>
      </div>

      <Card>
        <CardContent className="grid grid-cols-2 gap-2 py-4 text-xs">
          <span className="text-muted-foreground">Status dispute</span>
          <span className="text-right font-medium">{detail.state}</span>
          <span className="text-muted-foreground">Status order line</span>
          <span className="text-right font-medium">{detail.lineStatus}</span>
          <span className="text-muted-foreground">Dibuka oleh</span>
          <span className="text-right font-medium">
            {detail.openedByName} ({detail.openedByRole})
          </span>
          <span className="text-muted-foreground">Renter</span>
          <span className="text-right font-medium">{detail.renterName}</span>
          <span className="text-muted-foreground">Nilai klaim (advisory)</span>
          <span className="text-right font-medium">{formatRupiah(detail.claimAmount)}</span>
          <span className="text-muted-foreground">Dibuka</span>
          <span className="text-right font-medium">{formatJakarta(detail.createdAt)}</span>
          {detail.resolvedAt && (
            <>
              <span className="text-muted-foreground">Diselesaikan</span>
              <span className="text-right font-medium">{formatJakarta(detail.resolvedAt)}</span>
            </>
          )}
        </CardContent>
      </Card>

      <div className="flex flex-col gap-2">
        <h2 className="text-base font-semibold">Alasan</h2>
        <p className="text-sm text-muted-foreground">{detail.reason}</p>
      </div>

      {detail.messages.length > 0 && (
        <div className="flex flex-col gap-2">
          <h2 className="text-base font-semibold">Percakapan</h2>
          {detail.messages.map((message) => (
            <Card key={message.id}>
              <CardContent className="flex flex-col gap-1 py-3">
                <div className="flex items-center justify-between text-xs text-muted-foreground">
                  <span className="font-medium text-foreground">{message.senderName}</span>
                  <span>{formatJakarta(message.createdAt)}</span>
                </div>
                <p className="text-sm">{message.body}</p>
              </CardContent>
            </Card>
          ))}
        </div>
      )}

      {detail.state === "open" ? (
        <ResolveForm disputeId={detail.id} />
      ) : (
        <p className="text-sm text-muted-foreground">
          Dispute ini sudah {detail.state === "resolved" ? "diselesaikan" : "ditarik"} — tidak ada aksi
          lagi. Rincian pembagian deposit ada di{" "}
          <Link href={`/admin/deposits?orderId=${detail.orderId}`} className="text-primary hover:underline">
            Deposit History
          </Link>
          .
        </p>
      )}
    </div>
  );
}
