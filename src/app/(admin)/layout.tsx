import { redirect } from "next/navigation";
import { getSession } from "@/lib/session";
import { OperatorNav, type OperatorNavItem } from "@/components/renthub/operator-nav";
import { PageShell } from "@/components/renthub/page-shell";

const ADMIN_NAV: OperatorNavItem[] = [
  { href: "/admin/kyc", label: "Verifikasi KYC" },
  { href: "/admin/items", label: "Item" },
  { href: "/admin/users", label: "Pengguna" },
  { href: "/admin/promos", label: "Promo" },
  { href: "/admin/categories", label: "Kategori" },
  { href: "/admin/cancellation-policies", label: "Kebijakan Pembatalan" },
  { href: "/admin/units", label: "Satuan" },
  { href: "/admin/dashboard", label: "Dashboard" },
  { href: "/admin/orders", label: "Order" },
  { href: "/admin/disputes", label: "Dispute" },
  { href: "/admin/withdrawals", label: "Penarikan" },
  { href: "/admin/deposits", label: "Deposit" },
  { href: "/admin/audit-log", label: "Audit Log" },
];

export default async function AdminLayout({ children }: { children: React.ReactNode }) {
  const session = await getSession();
  if (!session) redirect("/sign-in");
  if (session.user.role !== "admin") redirect("/");

  return (
    <PageShell variant="operator">
      <OperatorNav items={ADMIN_NAV} />
      {children}
    </PageShell>
  );
}
