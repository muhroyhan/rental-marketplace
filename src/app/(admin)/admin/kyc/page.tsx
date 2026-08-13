import type { Metadata } from "next";
import { db } from "@/db/client";
import { requireRole } from "@/lib/session";
import { listPendingKycRequests } from "@/modules/identity/queries";
import { EmptyState } from "@/components/renthub/empty-state";
import { formatJakarta } from "@/lib/time";
import { KycQueue } from "./kyc-queue";

export const metadata: Metadata = {
  title: "Verifikasi KYC — Admin RentHub",
  robots: { index: false, follow: false },
};

export default async function AdminKycPage() {
  await requireRole("admin");
  const requests = await listPendingKycRequests(db);

  return (
    <div className="flex flex-col gap-6">
      <h1 className="text-2xl font-semibold">Verifikasi KYC</h1>

      {requests.length === 0 ? (
        <EmptyState title="Tidak ada permintaan menunggu" description="Semua pengajuan KYC sudah direview." />
      ) : (
        <KycQueue
          requests={requests.map((r) => ({
            ...r,
            createdAtLabel: formatJakarta(r.createdAt),
          }))}
        />
      )}
    </div>
  );
}
