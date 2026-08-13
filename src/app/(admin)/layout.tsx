import { redirect } from "next/navigation";
import Link from "next/link";
import { getSession } from "@/lib/session";
import { SignOutButton } from "@/components/renthub/sign-out-button";

export default async function AdminLayout({ children }: { children: React.ReactNode }) {
  const session = await getSession();
  if (!session) redirect("/sign-in");
  if (session.user.role !== "admin") redirect("/");

  return (
    <div className="mx-auto flex w-full max-w-4xl flex-col gap-6 px-4 py-8">
      <nav className="flex items-center gap-4 border-b border-border pb-4 text-sm">
        <Link href="/admin/kyc" className="font-medium hover:underline">
          Verifikasi KYC
        </Link>
        <Link href="/admin/items" className="hover:underline">
          Item
        </Link>
        <Link href="/admin/users" className="hover:underline">
          Pengguna
        </Link>
        <Link href="/admin/promos" className="hover:underline">
          Promo
        </Link>
        <Link href="/admin/categories" className="hover:underline">
          Kategori
        </Link>
        <Link href="/admin/cancellation-policies" className="hover:underline">
          Kebijakan Pembatalan
        </Link>
        <Link href="/admin/units" className="hover:underline">
          Satuan
        </Link>
        <Link href="/admin/dashboard" className="hover:underline">
          Dashboard
        </Link>
        <Link href="/admin/orders" className="hover:underline">
          Order
        </Link>
        <Link href="/admin/disputes" className="hover:underline">
          Dispute
        </Link>
        <Link href="/admin/withdrawals" className="hover:underline">
          Penarikan
        </Link>
        <Link href="/admin/deposits" className="hover:underline">
          Deposit
        </Link>
        <Link href="/admin/audit-log" className="hover:underline">
          Audit Log
        </Link>
        <SignOutButton className="ml-auto hover:underline" />
      </nav>
      {children}
    </div>
  );
}
