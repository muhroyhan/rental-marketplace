"use client";

import { Switch } from "@/components/ui/switch";
import { Label } from "@/components/ui/label";
import { useGuide } from "./use-guide";

export function GuideToggle({ className }: { className?: string }) {
  const { enabled, setEnabled } = useGuide();

  return (
    <Label htmlFor="guide-toggle" className={className}>
      Panduan Portofolio
      <Switch
        id="guide-toggle"
        aria-label="Panduan Portofolio"
        checked={enabled}
        onCheckedChange={setEnabled}
      />
    </Label>
  );
}
