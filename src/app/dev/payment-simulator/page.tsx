import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { env } from "@/env";
import { PaymentSimulatorForm } from "./simulator-form";

export const metadata: Metadata = {
  title: "Payment Simulator (dev) — RentHub",
  robots: { index: false, follow: false },
};

/**
 * The guard must run per REQUEST, not at build time. Left static, this page is prerendered
 * using whatever `NODE_ENV` the build machine had — and `.env.local` pins it to
 * `development` — so a production deployment would serve HTML with the simulator form baked
 * in even though the route handler behind it correctly 403s.
 */
export const dynamic = "force-dynamic";

export default function PaymentSimulatorPage() {
  // Same rule the route enforces, applied to the page too so production serves a 404 rather
  // than a form whose submit would 403.
  if (env.NODE_ENV === "production") notFound();

  return (
    <div className="mx-auto flex w-full max-w-xl flex-col gap-6 px-4 py-10">
      <div>
        <h1 className="text-2xl font-semibold">Payment Simulator</h1>
        <p className="text-sm text-muted-foreground">
          Hanya tersedia di luar production. Menggantikan callback gateway asli yang belum ada
          di M1 ({"MockGateway"} saja).
        </p>
      </div>
      <PaymentSimulatorForm />
    </div>
  );
}
