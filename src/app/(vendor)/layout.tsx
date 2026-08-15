import { redirect } from "next/navigation";
import { getSession } from "@/lib/session";
import { OperatorNav, type OperatorNavItem } from "@/components/renthub/operator-nav";
import { PageShell } from "@/components/renthub/page-shell";

const VENDOR_NAV: OperatorNavItem[] = [
  { href: "/vendor/dashboard", label: "Dashboard" },
  { href: "/vendor/items", label: "Item Saya" },
  { href: "/vendor/promos", label: "Promo" },
  { href: "/vendor/orders", label: "Pesanan Masuk" },
  { href: "/vendor/withdrawals", label: "Pencairan" },
  { href: "/vendor/notifications", label: "Notifikasi" },
];

export default async function VendorLayout({ children }: { children: React.ReactNode }) {
  const session = await getSession();
  if (!session) redirect("/sign-in");
  // "Vendor" is a capability (owning a store), not a role — any signed-in user may enter
  // this route group. Which pages additionally require an existing store is each page's own
  // concern (`/vendor/stores/new` needs the OPPOSITE check: redirect away once one exists).

  return (
    <PageShell variant="operator">
      <OperatorNav items={VENDOR_NAV} />
      {children}
    </PageShell>
  );
}
