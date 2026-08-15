import type { Metadata } from "next";
import { db } from "@/db/client";
import { requireSession } from "@/lib/session";
import { getUserProfile } from "@/modules/identity/queries";
import { VerifyPhonePanel } from "./verify-phone-panel";

export const metadata: Metadata = {
  title: "Verifikasi Nomor Telepon — RentHub",
  robots: { index: false, follow: false },
};

export default async function VerifyPhonePage() {
  const session = await requireSession();
  const profile = await getUserProfile(db, session.user.id);

  return (
    <div className="flex flex-col gap-6">
      <h1 className="font-heading text-2xl font-semibold">Verifikasi Nomor Telepon</h1>
      <VerifyPhonePanel phone={profile?.phone ?? null} verified={profile?.phoneVerified ?? false} />
    </div>
  );
}
