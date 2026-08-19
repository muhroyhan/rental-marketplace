"use client";

import { useCallback, useEffect, useSyncExternalStore } from "react";

const STORAGE_KEY = "renthub:guide-enabled";

// Same-tab writes don't fire the browser's `storage` event (only cross-tab ones do), so
// `setEnabled` notifies this module-level listener set directly — `useSyncExternalStore` is the
// React-sanctioned way to read an external store like `localStorage` without the "setState
// synchronously within an effect" cascading-render problem a manual `useEffect` + `useState`
// pair runs into for this same read-on-mount case.
const listeners = new Set<() => void>();

function emitChange() {
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  window.addEventListener("storage", listener);
  return () => {
    listeners.delete(listener);
    window.removeEventListener("storage", listener);
  };
}

function getSnapshot(): boolean {
  return window.localStorage.getItem(STORAGE_KEY) === "true";
}

function getServerSnapshot(): boolean {
  return false;
}

/** First client-persisted UI preference in this codebase — everything else (cart, notifications) is server/DB-backed. */
export function useGuideStorage(): [boolean, (next: boolean) => void] {
  const enabled = useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot);

  const setEnabled = useCallback((next: boolean) => {
    window.localStorage.setItem(STORAGE_KEY, String(next));
    emitChange();
  }, []);

  // One-shot `?guide=on` / `?guide=off` override on mount, so the (unwired) Playwright
  // screenshot script can force a state without seeding `localStorage` itself — see
  // `e2e/scripts/capture-design-screenshots.ts` phase 11.
  useEffect(() => {
    const queryOverride = new URLSearchParams(window.location.search).get("guide");
    if (queryOverride === "on" || queryOverride === "off") {
      setEnabled(queryOverride === "on");
    }
  }, [setEnabled]);

  return [enabled, setEnabled];
}
