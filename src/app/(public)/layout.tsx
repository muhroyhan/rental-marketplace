import { db } from "@/db/client";
import { getSession } from "@/lib/session";
import { getActiveCartForUser, listCartLineDisplays } from "@/modules/cart/queries";
import { BottomTabBar } from "@/components/renthub/bottom-tab-bar";
import { SiteHeader } from "@/components/renthub/site-header";
import { TAB_BAR_CLEARANCE } from "@/components/renthub/page-shell";

export default async function PublicLayout({ children }: { children: React.ReactNode }) {
  const session = await getSession();
  const cartCount = session ? await countCartLines(session.user.id) : 0;

  return (
    // The clearance belongs on the OUTER column, not on `<main>`: the footer is main's sibling
    // and renders below it, so padding on main alone still left the footer under the tab bar.
    <div className={`flex min-h-screen flex-col ${TAB_BAR_CLEARANCE}`}>
      <SiteHeader session={session} />
      {/*
        Pages in this group own their own `max-w-*` container (see `(grid)/page.tsx`), so this
        deliberately does NOT wrap them in `PageShell` — that would double the horizontal padding.
      */}
      <main className="flex-1">{children}</main>
      <footer className="border-t border-border py-8 text-center text-sm text-muted-foreground">
        © {new Date().getFullYear()} RentHub
      </footer>
      <BottomTabBar cartCount={cartCount} signedIn={Boolean(session)} />
    </div>
  );
}

/** Read-only reuse of the cart queries the cart page already runs — no new counting rules. */
async function countCartLines(userId: string): Promise<number> {
  const cart = await getActiveCartForUser(db, userId);
  if (!cart) return 0;
  return (await listCartLineDisplays(db, cart.id)).length;
}
