"use client";

import { createContext, useMemo, type ReactNode } from "react";
import { useGuideStorage } from "@/lib/guide/use-guide-storage";

export type GuideContextValue = {
  enabled: boolean;
  setEnabled: (next: boolean) => void;
  toggle: () => void;
};

export const GuideContext = createContext<GuideContextValue | null>(null);

/**
 * Second (and, for now, only other) app-wide client provider alongside `QueryClientProvider` in
 * `src/app/providers.tsx` — a single global mount so the toggle survives navigating between
 * route groups, rather than one instance per (public)/(renter)/(vendor)/(admin) layout.
 */
export function GuideProvider({ children }: { children: ReactNode }) {
  const [enabled, setEnabled] = useGuideStorage();

  const value = useMemo<GuideContextValue>(
    () => ({
      enabled,
      setEnabled,
      toggle: () => setEnabled(!enabled),
    }),
    [enabled, setEnabled],
  );

  return <GuideContext.Provider value={value}>{children}</GuideContext.Provider>;
}
