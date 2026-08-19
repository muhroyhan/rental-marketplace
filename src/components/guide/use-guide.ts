"use client";

import { useContext } from "react";
import { GuideContext, type GuideContextValue } from "./guide-provider";

export function useGuide(): GuideContextValue {
  const context = useContext(GuideContext);
  if (!context) {
    throw new Error("useGuide must be used within a GuideProvider");
  }
  return context;
}
