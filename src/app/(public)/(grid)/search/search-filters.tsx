"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import { MapPinIcon } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import { cn } from "@/lib/utils";
import type { SearchSort } from "@/integrations/search";

const SORT_LABELS: Record<SearchSort, string> = {
  relevance: "Paling relevan",
  popular: "Paling populer",
  price_asc: "Harga terendah",
  price_desc: "Harga tertinggi",
  distance: "Terdekat",
};

const RADIUS_OPTIONS_KM = [5, 10, 25, 50, 100];

/**
 * Design audit (Phase 6.5 finding #2) — the raw Latitude/Longitude number inputs this used
 * to render are developer-facing UI no benchmark marketplace exposes; the standard pattern
 * is a city chip that opens a picker. Coordinates are approximate city-center points (public
 * knowledge, not sourced from any user data) — purely a client-side lookup table feeding the
 * exact same `lat`/`lng`/`radiusKm` params the geolocation button already writes, so the
 * search query itself (`page.tsx`, `integrations/search`) needed zero changes.
 */
const CITY_OPTIONS: { label: string; lat: number; lng: number }[] = [
  { label: "Jakarta", lat: -6.2088, lng: 106.8456 },
  { label: "Bandung", lat: -6.9175, lng: 107.6191 },
  { label: "Surabaya", lat: -7.2575, lng: 112.7521 },
  { label: "Yogyakarta", lat: -7.7956, lng: 110.3695 },
  { label: "Semarang", lat: -6.9932, lng: 110.4203 },
  { label: "Medan", lat: 3.5952, lng: 98.6722 },
  { label: "Makassar", lat: -5.1477, lng: 119.4327 },
  { label: "Denpasar", lat: -8.6705, lng: 115.2126 },
  { label: "Malang", lat: -7.9666, lng: 112.6326 },
  { label: "Palembang", lat: -2.9761, lng: 104.7754 },
  { label: "Balikpapan", lat: -1.2379, lng: 116.8529 },
  { label: "Pekanbaru", lat: 0.5071, lng: 101.4478 },
];

function matchedCity(lat: string, lng: string): string | null {
  if (!lat || !lng) return null;
  const match = CITY_OPTIONS.find(
    (city) => Math.abs(city.lat - Number(lat)) < 0.01 && Math.abs(city.lng - Number(lng)) < 0.01,
  );
  return match?.label ?? null;
}

export function SearchFilters({
  q,
  city,
  lat,
  lng,
  radiusKm,
  sort,
}: {
  q: string;
  city: string;
  lat: string;
  lng: string;
  radiusKm: string;
  sort: SearchSort;
}) {
  const router = useRouter();
  const [latValue, setLatValue] = useState(lat);
  const [lngValue, setLngValue] = useState(lng);
  const [radiusValue, setRadiusValue] = useState(Number(radiusKm) || 25);
  const [geoPending, setGeoPending] = useState(false);
  const [pickerOpen, setPickerOpen] = useState(false);

  function navigate(next: { lat?: string; lng?: string; radiusKm?: string; sort?: string }) {
    const params = new URLSearchParams();
    if (q) params.set("q", q);
    if (city) params.set("city", city);
    const nextLat = next.lat ?? latValue;
    const nextLng = next.lng ?? lngValue;
    if (nextLat && nextLng) {
      params.set("lat", nextLat);
      params.set("lng", nextLng);
      params.set("radiusKm", next.radiusKm ?? String(radiusValue));
    }
    if (next.sort ?? sort) params.set("sort", next.sort ?? sort);
    router.push(`/search?${params.toString()}`);
  }

  function useCurrentLocation() {
    const geolocation = navigator.geolocation;
    if (!geolocation) {
      toast.error("Perangkat ini tidak mendukung geolokasi");
      return;
    }
    setGeoPending(true);
    geolocation.getCurrentPosition(
      (position) => {
        const nextLat = String(position.coords.latitude);
        const nextLng = String(position.coords.longitude);
        setLatValue(nextLat);
        setLngValue(nextLng);
        setGeoPending(false);
        setPickerOpen(false);
        navigate({ lat: nextLat, lng: nextLng });
      },
      () => {
        setGeoPending(false);
        toast.error("Gagal membaca lokasi — izin ditolak atau tidak tersedia");
      },
    );
  }

  function selectCity(option: (typeof CITY_OPTIONS)[number]) {
    const nextLat = String(option.lat);
    const nextLng = String(option.lng);
    setLatValue(nextLat);
    setLngValue(nextLng);
    setPickerOpen(false);
    navigate({ lat: nextLat, lng: nextLng });
  }

  function clearLocation() {
    setLatValue("");
    setLngValue("");
    setPickerOpen(false);
    navigate({ lat: "", lng: "" });
  }

  const locationActive = Boolean(latValue && lngValue);
  const activeCityLabel = matchedCity(latValue, lngValue);

  return (
    <div className="flex flex-col gap-3 rounded-xl bg-card p-4 ring-1 ring-foreground/10">
      <div className="flex flex-wrap items-center gap-3">
        <Dialog open={pickerOpen} onOpenChange={setPickerOpen}>
          <DialogTrigger render={<Button type="button" variant={locationActive ? "secondary" : "outline"} />}>
            <MapPinIcon className="size-4" />
            {locationActive ? (activeCityLabel ?? `Lokasi aktif · ${radiusValue} km`) : "Pilih lokasi"}
          </DialogTrigger>
          <DialogContent className="max-h-[85vh] overflow-y-auto">
            <DialogHeader>
              <DialogTitle>Cari di sekitar lokasi</DialogTitle>
              <DialogDescription>Pilih kota atau gunakan lokasi perangkat Anda.</DialogDescription>
            </DialogHeader>

            <Button type="button" variant="outline" disabled={geoPending} onClick={useCurrentLocation} className="w-full">
              <MapPinIcon className="size-4" />
              {geoPending ? "Membaca lokasi..." : "Gunakan lokasi saya"}
            </Button>

            <div className="flex flex-col gap-2">
              <span className="text-xs text-muted-foreground">Atau pilih kota</span>
              <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
                {CITY_OPTIONS.map((option) => (
                  <button
                    key={option.label}
                    type="button"
                    onClick={() => selectCity(option)}
                    className={cn(
                      "rounded-lg border border-border px-3 py-2 text-left text-sm transition-colors hover:border-primary/40 hover:bg-primary/5",
                      activeCityLabel === option.label && "border-primary bg-primary/5 text-primary",
                    )}
                  >
                    {option.label}
                  </button>
                ))}
              </div>
            </div>

            <div className="flex flex-col gap-2">
              <span className="text-xs text-muted-foreground">Radius pencarian</span>
              <div className="flex flex-wrap gap-2">
                {RADIUS_OPTIONS_KM.map((km) => (
                  <button
                    key={km}
                    type="button"
                    onClick={() => setRadiusValue(km)}
                    className={cn(
                      "rounded-4xl border border-border px-3 py-1.5 text-sm transition-colors hover:border-primary/40 hover:bg-primary/5",
                      radiusValue === km && "border-primary bg-primary/5 text-primary",
                    )}
                  >
                    {km} km
                  </button>
                ))}
              </div>
            </div>

            <DialogFooter>
              {locationActive && (
                <Button type="button" variant="ghost" onClick={clearLocation}>
                  Hapus lokasi
                </Button>
              )}
              <Button
                type="button"
                disabled={!locationActive}
                onClick={() => {
                  setPickerOpen(false);
                  navigate({});
                }}
              >
                Terapkan lokasi
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>

        {locationActive && <Badge variant="secondary">Radius {radiusValue} km</Badge>}

        <div className="ml-auto flex flex-col gap-1">
          <span className="text-xs text-muted-foreground">Urutkan</span>
          <select
            value={sort}
            onChange={(e) => navigate({ sort: e.target.value })}
            className="h-10 rounded-lg border border-input bg-transparent px-2.5 text-sm outline-none focus-visible:border-ring"
          >
            {Object.entries(SORT_LABELS).map(([value, label]) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </select>
        </div>
      </div>
    </div>
  );
}
