import type { Metadata } from "next";
import { db } from "@/db/client";
import { requireSession } from "@/lib/session";
import { listUserBankInfo } from "@/modules/identity/queries";
import { BankAccountManager } from "./bank-account-manager";

export const metadata: Metadata = {
  title: "Rekening Bank — RentHub",
  robots: { index: false, follow: false },
};

export default async function BankAccountsPage() {
  const session = await requireSession();
  const accounts = await listUserBankInfo(db, session.user.id);

  return (
    <div className="flex flex-col gap-6">
      <div>
        <h1 className="font-heading text-2xl font-semibold">Rekening Bank</h1>
        <p className="text-sm text-muted-foreground">
          Tujuan pencairan saldo. Pastikan nama pemilik rekening sama dengan nama di akun Anda.
        </p>
      </div>
      <BankAccountManager accounts={accounts} />
    </div>
  );
}
