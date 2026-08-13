"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import type { SearchSort } from "@/integrations/search";

const SORT_LABELS: Record<SearchSort, string> = {
  relevance: "Paling relevan",
  popular: "Paling populer",
  price_asc: "Harga terendah",
  price_desc: "Harga tertinggi",
  distance: "Terdekat",
};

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
  const [radiusValue, setRadiusValue] = useState(radiusKm || "25");
  const [geoPending, setGeoPending] = useState(false);

  function navigate(next: { lat?: string; lng?: string; radiusKm?: string; sort?: string }) {
    const params = new URLSearchParams();
    if (q) params.set("q", q);
    if (city) params.set("city", city);
    const nextLat = next.lat ?? latValue;
    const nextLng = next.lng ?? lngValue;
    if (nextLat && nextLng) {
      params.set("lat", nextLat);
      params.set("lng", nextLng);
      params.set("radiusKm", next.radiusKm ?? radiusValue);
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
        navigate({ lat: nextLat, lng: nextLng });
      },
      () => {
        setGeoPending(false);
        toast.error("Gagal membaca lokasi — izin ditolak atau tidak tersedia");
      },
    );
  }

  function clearLocation() {
    setLatValue("");
    setLngValue("");
    navigate({ lat: "", lng: "" });
  }

  return (
    <div className="flex flex-wrap items-end gap-2 rounded-lg border border-border p-3">
      <div className="flex flex-col gap-1">
        <span className="text-xs text-muted-foreground">Latitude</span>
        <Input
          type="number"
          step="any"
          placeholder="Latitude"
          value={latValue}
          onChange={(e) => setLatValue(e.target.value)}
          className="w-32"
        />
      </div>
      <div className="flex flex-col gap-1">
        <span className="text-xs text-muted-foreground">Longitude</span>
        <Input
          type="number"
          step="any"
          placeholder="Longitude"
          value={lngValue}
          onChange={(e) => setLngValue(e.target.value)}
          className="w-32"
        />
      </div>
      <div className="flex flex-col gap-1">
        <span className="text-xs text-muted-foreground">Radius (km)</span>
        <Input
          type="number"
          step="any"
          min="1"
          value={radiusValue}
          onChange={(e) => setRadiusValue(e.target.value)}
          className="w-24"
        />
      </div>
      <Button type="button" variant="outline" disabled={geoPending} onClick={useCurrentLocation}>
        {geoPending ? "Membaca..." : "Gunakan lokasi saya"}
      </Button>
      <Button type="button" variant="outline" onClick={() => navigate({})}>
        Terapkan lokasi
      </Button>
      {(latValue || lngValue) && (
        <Button type="button" variant="ghost" onClick={clearLocation}>
          Hapus lokasi
        </Button>
      )}

      <div className="ml-auto flex flex-col gap-1">
        <span className="text-xs text-muted-foreground">Urutkan</span>
        <select
          value={sort}
          onChange={(e) => navigate({ sort: e.target.value })}
          className="h-9 rounded-lg border border-input bg-transparent px-2 text-sm outline-none focus-visible:border-ring"
        >
          {Object.entries(SORT_LABELS).map(([value, label]) => (
            <option key={value} value={value}>
              {label}
            </option>
          ))}
        </select>
      </div>
    </div>
  );
}
