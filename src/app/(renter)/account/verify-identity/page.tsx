import type { Metadata } from "next";
import { db } from "@/db/client";
import { requireSession } from "@/lib/session";
import { getUserProfile } from "@/modules/identity/queries";
import { Card, CardContent } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { VerifyIdentityForm } from "./verify-identity-form";

export const metadata: Metadata = {
  title: "Verifikasi Identitas (KYC) — RentHub",
  robots: { index: false, follow: false },
};

const KYC_LABEL: Record<string, string> = {
  pending: "Menunggu review",
  in_review: "Sedang direview",
  verified: "Terverifikasi",
  rejected: "Ditolak",
};

export default async function VerifyIdentityPage() {
  const session = await requireSession();
  const profile = await getUserProfile(db, session.user.id);
  const status = profile?.latestKycStatus ?? null;

  return (
    <div className="flex flex-col gap-6">
      <h1 className="font-heading text-2xl font-semibold">Verifikasi Identitas (KYC)</h1>

      {status ? (
        <Card>
          <CardContent className="flex items-center justify-between py-6 text-sm">
            <span>Status pengajuan identitas Anda</span>
            <Badge variant={status === "verified" ? "success" : status === "rejected" ? "destructive" : "warning"}>
              {KYC_LABEL[status]}
            </Badge>
          </CardContent>
        </Card>
      ) : (
        <Card>
          <CardContent className="py-6">
            <VerifyIdentityForm />
          </CardContent>
        </Card>
      )}
    </div>
  );
}
