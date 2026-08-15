import {
  BabyIcon,
  BikeIcon,
  CameraIcon,
  CarIcon,
  DumbbellIcon,
  GamepadIcon,
  LaptopIcon,
  PackageIcon,
  PartyPopperIcon,
  ShirtIcon,
  SofaIcon,
  TentIcon,
  WrenchIcon,
  type LucideIcon,
} from "lucide-react";

const KEYWORD_ICONS: [pattern: RegExp, icon: LucideIcon][] = [
  [/kamera|camera|foto/i, CameraIcon],
  [/pesta|party|dekorasi|event/i, PartyPopperIcon],
  [/alat|tool|perkakas/i, WrenchIcon],
  [/sepeda|motor|bike/i, BikeIcon],
  [/camping|tenda|outdoor|hiking|mendaki/i, TentIcon],
  [/baju|kostum|pakaian|fashion/i, ShirtIcon],
  [/furnitur|furniture|sofa|meja|kursi/i, SofaIcon],
  [/game|mainan|toy/i, GamepadIcon],
  [/mobil|car|kendaraan/i, CarIcon],
  [/elektronik|laptop|komputer|gadget/i, LaptopIcon],
  [/bayi|anak|baby|kids/i, BabyIcon],
  [/olahraga|sport|fitness|gym/i, DumbbellIcon],
];

/**
 * Design audit (Phase 6.5 finding #9) — category chips had no icon at all, unlike every
 * benchmark marketplace's category grid. `category` has no icon column in the schema (UI
 * plan §10's flagged gap, same class as store's missing logo column) — this is a
 * client-side keyword→icon lookup by category NAME, not new data, with a generic fallback
 * for any name that matches nothing.
 */
export function CategoryIcon({ name, className }: { name: string; className?: string }) {
  const Icon = KEYWORD_ICONS.find(([pattern]) => pattern.test(name))?.[1] ?? PackageIcon;
  return <Icon aria-hidden className={className} />;
}
