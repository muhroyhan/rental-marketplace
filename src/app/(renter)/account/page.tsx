import Link from "next/link";
import type { Metadata } from "next";
import { db } from "@/db/client";
import { requireSession } from "@/lib/session";
import { getUserProfile } from "@/modules/identity/queries";
import { listStoresForOwner } from "@/modules/catalog/queries";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";

export const metadata: Metadata = {
  title: "Akun Saya — RentHub",
  robots: { index: false, follow: false },
};

const KYC_LABEL: Record<string, string> = {
  pending: "Menunggu review",
  in_review: "Sedang direview",
  verified: "Terverifikasi",
  rejected: "Ditolak",
};

export default async function AccountPage() {
  const session = await requireSession();
  const profile = await getUserProfile(db, session.user.id);
  if (!profile) return null;
  const stores = await listStoresForOwner(db, session.user.id);
  const hasStore = stores.length > 0;

  return (
    <div className="flex flex-col gap-6">
      <h1 className="font-heading text-2xl font-semibold">Akun Saya</h1>

      <Card>
        <CardHeader>
          <CardTitle>{profile.name}</CardTitle>
        </CardHeader>
        <CardContent className="space-y-3">
          <div className="flex items-center justify-between text-sm">
            <span>{profile.email}</span>
            <Badge variant={profile.emailVerified ? "success" : "warning"}>
              {profile.emailVerified ? "Terverifikasi" : "Belum verifikasi"}
            </Badge>
          </div>
          <div className="flex items-center justify-between text-sm">
            <span>{profile.phone ?? "Belum ada nomor telepon"}</span>
            <Badge variant={profile.phoneVerified ? "success" : "warning"}>
              {profile.phoneVerified ? "Terverifikasi" : "Belum verifikasi"}
            </Badge>
          </div>
          <div className="flex items-center justify-between text-sm">
            <span>Identitas (KYC)</span>
            <Badge
              variant={
                profile.latestKycStatus === "verified"
                  ? "success"
                  : profile.latestKycStatus === "rejected"
                    ? "destructive"
                    : "warning"
              }
            >
              {profile.latestKycStatus ? KYC_LABEL[profile.latestKycStatus] : "Belum diajukan"}
            </Badge>
          </div>
          <div className="flex items-center justify-between text-sm">
            <span>Status akun</span>
            <Badge variant={profile.isFullyVerified ? "success" : "warning"}>
              {profile.isFullyVerified ? "Fully verified" : "Belum lengkap"}
            </Badge>
          </div>
        </CardContent>
      </Card>

      <nav className="flex flex-col gap-2 text-sm">
        {!profile.emailVerified && (
          <Link className="text-primary underline underline-offset-4" href="/account/verify-email">
            Verifikasi email
          </Link>
        )}
        {!profile.phoneVerified && (
          <Link className="text-primary underline underline-offset-4" href="/account/verify-phone">
            Verifikasi nomor telepon
          </Link>
        )}
        {profile.latestKycStatus !== "verified" && (
          <Link className="text-primary underline underline-offset-4" href="/account/verify-identity">
            Verifikasi identitas (KYC)
          </Link>
        )}
        <Link className="text-primary underline underline-offset-4" href="/orders">
          Pesanan saya
        </Link>
        <Link className="text-primary underline underline-offset-4" href="/account/addresses">
          Alamat saya
        </Link>
        <Link className="text-primary underline underline-offset-4" href="/account/bank-accounts">
          Rekening bank
        </Link>
        <Link className="text-primary underline underline-offset-4" href="/account/balance">
          Saldo & tagihan
        </Link>
        <Link className="text-primary underline underline-offset-4" href="/account/withdrawals">
          Penarikan saldo
        </Link>
        <Link className="text-primary underline underline-offset-4" href="/account/notifications">
          Notifikasi
        </Link>
        {hasStore ? (
          <Link className="text-primary underline underline-offset-4" href="/vendor/dashboard">
            Kelola toko
          </Link>
        ) : (
          <Link className="text-primary underline underline-offset-4" href="/vendor/stores/new">
            Buka toko
          </Link>
        )}
      </nav>
    </div>
  );
}
