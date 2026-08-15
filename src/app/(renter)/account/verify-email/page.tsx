import type { Metadata } from "next";
import { db } from "@/db/client";
import { requireSession } from "@/lib/session";
import { getUserProfile } from "@/modules/identity/queries";
import { VerifyEmailPanel } from "./verify-email-panel";

export const metadata: Metadata = {
  title: "Verifikasi Email — RentHub",
  robots: { index: false, follow: false },
};

export default async function VerifyEmailPage() {
  const session = await requireSession();
  const profile = await getUserProfile(db, session.user.id);

  return (
    <div className="flex flex-col gap-6">
      <h1 className="font-heading text-2xl font-semibold">Verifikasi Email</h1>
      <VerifyEmailPanel email={profile?.email ?? ""} verified={profile?.emailVerified ?? false} />
    </div>
  );
}
