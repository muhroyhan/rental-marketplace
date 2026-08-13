import { redirect } from "next/navigation";
import Link from "next/link";
import { getSession } from "@/lib/session";
import { SignOutButton } from "@/components/renthub/sign-out-button";

export default async function VendorLayout({ children }: { children: React.ReactNode }) {
  const session = await getSession();
  if (!session) redirect("/sign-in");
  // "Vendor" is a capability (owning a store), not a role — any signed-in user may enter
  // this route group. Which pages additionally require an existing store is each page's own
  // concern (`/vendor/stores/new` needs the OPPOSITE check: redirect away once one exists).

  return (
    <div className="mx-auto flex w-full max-w-4xl flex-col gap-6 px-4 py-8">
      <nav className="flex items-center gap-4 border-b border-border pb-4 text-sm">
        <Link href="/vendor/dashboard" className="font-medium hover:underline">
          Dashboard
        </Link>
        <Link href="/vendor/items" className="hover:underline">
          Item Saya
        </Link>
        <Link href="/vendor/promos" className="hover:underline">
          Promo
        </Link>
        <Link href="/vendor/orders" className="hover:underline">
          Pesanan Masuk
        </Link>
        <Link href="/vendor/withdrawals" className="hover:underline">
          Pencairan
        </Link>
        <Link href="/vendor/notifications" className="hover:underline">
          Notifikasi
        </Link>
        <SignOutButton className="ml-auto hover:underline" />
      </nav>
      {children}
    </div>
  );
}
