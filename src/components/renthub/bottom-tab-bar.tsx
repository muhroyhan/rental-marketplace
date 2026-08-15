"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { HomeIcon, ReceiptTextIcon, SearchIcon, ShoppingCartIcon, UserIcon } from "lucide-react";

import { cn } from "@/lib/utils";

type Tab = {
  href: string;
  label: string;
  /**
   * Overrides the accessible name. Two reasons, both real: the cart tab folds its badge count
   * into the name (a bare "Keranjang" would not tell a screen-reader user there are 3 items),
   * and every label here stays distinct from the desktop header's own "Keranjang"/"Pesanan"/
   * "Akun" links, which are in the DOM at the same time. Each one still contains its visible
   * text, so WCAG 2.5.3 (Label in Name) holds.
   */
  accessibleName: string;
  icon: typeof HomeIcon;
  /** Signed-out visitors get sent to sign-in, exactly as the old header nav did. */
  requiresSession: boolean;
};

function tabs(cartCount: number): Tab[] {
  return [
    { href: "/", label: "Beranda", accessibleName: "Beranda", icon: HomeIcon, requiresSession: false },
    { href: "/search", label: "Cari", accessibleName: "Cari", icon: SearchIcon, requiresSession: false },
    {
      href: "/cart",
      label: "Keranjang",
      accessibleName: cartCount > 0 ? `Keranjang saya, ${cartCount} item` : "Keranjang saya",
      icon: ShoppingCartIcon,
      requiresSession: true,
    },
    {
      href: "/orders",
      label: "Pesanan",
      accessibleName: "Pesanan saya",
      icon: ReceiptTextIcon,
      requiresSession: true,
    },
    { href: "/account", label: "Akun", accessibleName: "Akun saya", icon: UserIcon, requiresSession: true },
  ];
}

function isActive(pathname: string, href: string): boolean {
  // "/" would prefix-match every route, so the home tab is the one exact comparison.
  return href === "/" ? pathname === "/" : pathname === href || pathname.startsWith(`${href}/`);
}

/**
 * Mobile-only primary navigation (design plan Phase 2 §5). Fixed to the bottom of the viewport
 * so every destination sits in the thumb zone, rather than in the top-corner nav the desktop
 * header uses. Above `md` this is hidden and `SiteHeader` is the navigation instead.
 *
 * `cartCount` is read by the layout from the existing cart queries and passed down — this
 * component holds no cart state of its own.
 */
export function BottomTabBar({
  cartCount = 0,
  signedIn,
}: {
  cartCount?: number;
  signedIn: boolean;
}) {
  const pathname = usePathname();

  return (
    <nav
      aria-label="Navigasi utama"
      // Height is intentionally intrinsic (not pinned to `--tab-bar-height`): it must stay free
      // to grow with `pb-[var(--safe-bottom)]` on devices with a home indicator. `--tab-bar-height`
      // is this bar's height WITHOUT that safe-area padding — everything that stacks above the
      // bar adds `--safe-bottom` back in itself (see `STICKY_CTA_MOBILE`, `TAB_BAR_CLEARANCE`).
      className="fixed inset-x-0 bottom-0 z-40 border-t border-border bg-background pb-[var(--safe-bottom)] md:hidden"
    >
      <ul className="flex items-stretch justify-around">
        {tabs(cartCount).map((tab) => {
          const active = isActive(pathname, tab.href);
          const href = tab.requiresSession && !signedIn ? "/sign-in" : tab.href;
          const Icon = tab.icon;

          return (
            <li key={tab.href} className="flex-1">
              <Link
                href={href}
                aria-label={tab.accessibleName}
                aria-current={active ? "page" : undefined}
                className={cn(
                  // h-16 keeps the tap target well past the 44px minimum across the full column.
                  "flex h-16 flex-col items-center justify-center gap-1 text-xs transition-colors",
                  active ? "text-primary" : "text-muted-foreground hover:text-foreground",
                )}
              >
                <span className="relative">
                  <Icon className="size-5" aria-hidden />
                  {tab.href === "/cart" && cartCount > 0 && (
                    <span
                      aria-hidden
                      className="absolute -top-1.5 -right-2 flex h-4 min-w-4 items-center justify-center rounded-4xl bg-primary px-1 text-[0.625rem] font-medium text-primary-foreground"
                    >
                      {cartCount > 9 ? "9+" : cartCount}
                    </span>
                  )}
                </span>
                {tab.label}
              </Link>
            </li>
          );
        })}
      </ul>
    </nav>
  );
}
