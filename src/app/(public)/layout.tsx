import Link from "next/link";
import { getSession } from "@/lib/session";
import { SignOutButton } from "@/components/renthub/sign-out-button";

export default async function PublicLayout({ children }: { children: React.ReactNode }) {
  const session = await getSession();

  return (
    <div className="flex min-h-screen flex-col">
      <header className="border-b border-border">
        <div className="mx-auto flex w-full max-w-6xl items-center justify-between gap-4 px-4 py-4">
          <Link href="/" className="text-lg font-semibold">
            RentHub
          </Link>
          <form action="/search" className="hidden max-w-md flex-1 sm:block">
            <input
              type="search"
              name="q"
              placeholder="Cari barang untuk disewa..."
              className="w-full rounded-lg border border-input bg-transparent px-3 py-1.5 text-sm outline-none focus-visible:border-ring"
            />
          </form>
          {/*
            This is the only header every page renders, so it is the only place a
            signed-in renter can be given a way back to their cart and their orders.
            Before this, `/orders` had no inbound link anywhere in the app and `/cart` was
            reachable only by the `router.push` that fires right after adding an item —
            close the tab and both were URL-typing exercises (audit U1.10).
          */}
          <nav className="flex items-center gap-4 text-sm">
            {session ? (
              <>
                <Link href="/cart">Keranjang</Link>
                <Link href="/orders">Pesanan</Link>
                <Link href="/account">Akun</Link>
                <SignOutButton />
              </>
            ) : (
              <>
                <Link href="/sign-in">Masuk</Link>
                <Link href="/sign-up" className="font-medium text-primary">
                  Daftar
                </Link>
              </>
            )}
          </nav>
        </div>
      </header>
      <main className="flex-1">{children}</main>
      <footer className="border-t border-border py-8 text-center text-sm text-muted-foreground">
        © {new Date().getFullYear()} RentHub
      </footer>
    </div>
  );
}
