import Link from "next/link";
import { redirect } from "next/navigation";
import { getSession } from "@/lib/session";

/**
 * Deliberately the one consumer surface WITHOUT `SiteHeader`/`BottomTabBar`: sign-in and
 * sign-up are single-purpose pages, and the form is short enough that its submit button already
 * lands in the thumb zone without a sticky bar. Just a logo home, so a visitor who opened this
 * by accident is not trapped.
 */
export default async function AuthLayout({ children }: { children: React.ReactNode }) {
  const session = await getSession();
  if (session) redirect("/");

  return (
    <div className="mx-auto flex min-h-screen w-full max-w-sm flex-col justify-center gap-6 px-4 py-12">
      <Link href="/" className="text-center font-heading text-lg font-semibold text-primary">
        RentHub
      </Link>
      <div className="flex flex-col gap-6 rounded-2xl bg-card p-6 ring-1 ring-foreground/10 sm:p-8">
        {children}
      </div>
    </div>
  );
}
