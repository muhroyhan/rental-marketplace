import { redirect } from "next/navigation";
import { db } from "@/db/client";
import { getSession } from "@/lib/session";
import { getActiveCartForUser, listCartLineDisplays } from "@/modules/cart/queries";
import { BottomTabBar } from "@/components/renthub/bottom-tab-bar";
import { PageShell } from "@/components/renthub/page-shell";
import { SiteHeader } from "@/components/renthub/site-header";

/**
 * The `(public)` header does not wrap this route group, so before audit U1.10 a renter who
 * landed on `/cart`, `/orders` or `/account` had no navigation at all — not even back to
 * browsing. It now renders the SAME `SiteHeader`/`BottomTabBar` pair as `(public)` rather than
 * the near-duplicate nav it used to hand-maintain: both are the signed-in consumer surface.
 */
export default async function RenterLayout({ children }: { children: React.ReactNode }) {
  const session = await getSession();
  if (!session) redirect("/sign-in");

  const cart = await getActiveCartForUser(db, session.user.id);
  const cartCount = cart ? (await listCartLineDisplays(db, cart.id)).length : 0;

  return (
    <div className="flex min-h-screen flex-col">
      <SiteHeader session={session} />
      <main className="flex-1">
        <PageShell>{children}</PageShell>
      </main>
      <BottomTabBar cartCount={cartCount} signedIn />
    </div>
  );
}
