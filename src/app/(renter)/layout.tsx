import { redirect } from "next/navigation";
import Link from "next/link";
import { getSession } from "@/lib/session";
import { SignOutButton } from "@/components/renthub/sign-out-button";

/**
 * The `(public)` header does not wrap this route group, so before audit U1.10 a renter who
 * landed on `/cart`, `/orders` or `/account` had no navigation at all — not even back to
 * browsing. Shaped like `(vendor)/layout.tsx`'s nav rather than a second design: the two
 * groups are the same kind of signed-in area.
 */
export default async function RenterLayout({ children }: { children: React.ReactNode }) {
  const session = await getSession();
  if (!session) redirect("/sign-in");

  return (
    <div className="mx-auto flex w-full max-w-2xl flex-col gap-6 px-4 py-8">
      <nav className="flex items-center gap-4 border-b border-border pb-4 text-sm">
        <Link href="/" className="font-medium hover:underline">
          RentHub
        </Link>
        <Link href="/cart" className="hover:underline">
          Keranjang
        </Link>
        <Link href="/orders" className="hover:underline">
          Pesanan
        </Link>
        <Link href="/account" className="hover:underline">
          Akun
        </Link>
        <SignOutButton className="ml-auto hover:underline" />
      </nav>
      {children}
    </div>
  );
}
