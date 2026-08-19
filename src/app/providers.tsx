"use client";

import { useState, type ReactNode } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { Toaster } from "@/components/ui/sonner";
import { GuideProvider } from "@/components/guide/guide-provider";
import { GuideDock } from "@/components/guide/guide-dock";

/**
 * React Query is only instantiated for the polling/on-demand cases the UI plan names
 * explicitly (payment status, order status, vendor order queue, availability picker) —
 * most reads are plain Server Component fetches and never touch this client.
 *
 * `GuideProvider` (Portfolio Interactive Guide) is the second app-wide client provider, mounted
 * once here rather than per route-group layout so its on/off preference survives navigating
 * between (public)/(renter)/(vendor)/(admin) — see the guide master plan's route-scoping
 * decision. It only ever reads its own localStorage preference; it has no reach into any
 * business-logic module.
 */
export function Providers({ children }: { children: ReactNode }) {
  const [queryClient] = useState(() => new QueryClient({
    defaultOptions: { queries: { staleTime: 10_000 } },
  }));

  return (
    <QueryClientProvider client={queryClient}>
      <GuideProvider>
        {children}
        {/* Renders nothing until the guide is on; then holds the tour + "behind the scenes" panel. */}
        <GuideDock />
        <Toaster />
      </GuideProvider>
    </QueryClientProvider>
  );
}
