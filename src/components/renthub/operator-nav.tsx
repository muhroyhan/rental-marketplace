"use client";

import { useState } from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { MenuIcon, XIcon } from "lucide-react";

import { cn } from "@/lib/utils";
import { SignOutButton } from "@/components/renthub/sign-out-button";
import { GuideToggle } from "@/components/guide/guide-toggle";

export type OperatorNavItem = { href: string; label: string };

/**
 * Shared nav chrome for the two operator route groups (`(vendor)`, `(admin)`), replacing the
 * hand-maintained `<Link>` lists that had drifted apart in each layout file.
 *
 * Vendor and admin stay desktop-primary by design — no `BottomTabBar` here. What they do get is
 * a real mobile fallback: below `md` the row collapses behind a toggle instead of overflowing
 * off-screen, which matters most for admin's 13 entries.
 *
 * The link list is rendered ONCE and re-flowed with CSS rather than duplicated into separate
 * desktop/mobile trees, so each destination keeps exactly one accessible name in the DOM.
 */
export function OperatorNav({ items }: { items: OperatorNavItem[] }) {
  const [open, setOpen] = useState(false);
  const pathname = usePathname();

  return (
    <div className="flex flex-col gap-3 border-b border-border pb-4">
      <button
        type="button"
        onClick={() => setOpen((value) => !value)}
        aria-expanded={open}
        aria-label={open ? "Tutup menu" : "Buka menu"}
        className="flex h-10 w-fit items-center gap-2 rounded-lg border border-border px-3 text-sm md:hidden"
      >
        {open ? <XIcon className="size-4" aria-hidden /> : <MenuIcon className="size-4" aria-hidden />}
        Menu
      </button>

      <nav
        aria-label="Navigasi operator"
        className={cn(
          "flex-col items-start gap-3 text-sm md:flex md:flex-row md:flex-wrap md:items-center md:gap-4",
          open ? "flex" : "hidden",
        )}
      >
        {items.map((item, index) => {
          const active = pathname === item.href || pathname.startsWith(`${item.href}/`);
          return (
            <Link
              key={item.href}
              href={item.href}
              aria-current={active ? "page" : undefined}
              className={cn(
                "hover:underline",
                // The first entry is each group's home destination; it read as `font-medium`
                // in both layouts before this extraction, so that emphasis is preserved.
                index === 0 && "font-medium",
                active && "text-primary",
              )}
            >
              {item.label}
            </Link>
          );
        })}
        {/*
          G5: the only way into the Portfolio Guide from `(vendor)`/`(admin)` before this was
          navigating away to a `(public)`/`(renter)` page first — `GuideProvider`'s state is
          app-wide (localStorage), so the preference itself always worked here, there was just
          no switch in reach to set it. Same reasoning as `SiteHeader` for surfacing both the
          toggle and the discovery link into `/how-it-works` together.
        */}
        <Link href="/how-it-works" className="text-muted-foreground hover:text-foreground md:ml-auto">
          Cara kerja
        </Link>
        <GuideToggle className="text-xs" />
        <SignOutButton className="hover:underline" />
      </nav>
    </div>
  );
}
