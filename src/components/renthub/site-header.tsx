import Link from "next/link";
import type { getSession } from "@/lib/session";
import { SignOutButton } from "@/components/renthub/sign-out-button";
import { GuideToggle } from "@/components/guide/guide-toggle";

type Session = Awaited<ReturnType<typeof getSession>>;

/**
 * The public header, lifted verbatim out of `(public)/layout.tsx` so `(renter)` can render the
 * same chrome instead of its own near-duplicate nav. `getSession()` deliberately stays in the
 * layout files — this component only renders what it is handed.
 *
 * Desktop-only (`hidden md:block`): below `md` the `BottomTabBar` takes over, which is also
 * what finally gives mobile a search entry point. The old header hid its search box at `sm`
 * with nothing in its place, so on a phone the site had no way to search at all.
 */
export function SiteHeader({ session }: { session: Session }) {
  return (
    <header className="hidden border-b border-border md:block">
      <div className="mx-auto flex w-full max-w-6xl items-center justify-between gap-4 px-4 py-4">
        <Link href="/" className="text-lg font-semibold">
          RentHub
        </Link>
        <form action="/search" className="max-w-md flex-1">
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
          {/*
            Always visible, not gated on the toggle below: this is the discovery path TO the
            guide feature, so it can't only appear once a visitor has already found it.
          */}
          <Link href="/how-it-works" className="text-muted-foreground hover:text-foreground">
            Cara kerja
          </Link>
          <GuideToggle className="text-xs" />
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
  );
}
