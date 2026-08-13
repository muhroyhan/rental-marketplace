"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import { Card, CardContent } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { updateStoreLocationAction } from "../../actions";

export function StoreLocationEditor({
  storeId,
  latitude,
  longitude,
}: {
  storeId: string;
  latitude: number | null;
  longitude: number | null;
}) {
  const router = useRouter();
  const [lat, setLat] = useState(latitude !== null ? String(latitude) : "");
  const [lng, setLng] = useState(longitude !== null ? String(longitude) : "");
  const [pending, setPending] = useState(false);
  const [geoPending, setGeoPending] = useState(false);

  function useCurrentLocation() {
    if (!("geolocation" in navigator)) {
      toast.error("Perangkat ini tidak mendukung geolokasi");
      return;
    }
    setGeoPending(true);
    navigator.geolocation.getCurrentPosition(
      (position) => {
        setLat(String(position.coords.latitude));
        setLng(String(position.coords.longitude));
        setGeoPending(false);
      },
      () => {
        setGeoPending(false);
        toast.error("Gagal membaca lokasi — izin ditolak atau tidak tersedia");
      },
    );
  }

  async function save() {
    const parsedLat = Number(lat);
    const parsedLng = Number(lng);
    if (!Number.isFinite(parsedLat) || !Number.isFinite(parsedLng)) {
      toast.error("Latitude/longitude harus angka");
      return;
    }
    setPending(true);
    const result = await updateStoreLocationAction({ storeId, latitude: parsedLat, longitude: parsedLng });
    setPending(false);
    if (!result.ok) {
      toast.error(result.error.message);
      return;
    }
    toast.success("Pinpoint toko disimpan.");
    router.refresh();
  }

  return (
    <Card>
      <CardContent className="flex flex-col gap-2 py-4">
        <span className="text-sm text-muted-foreground">
          Pinpoint lokasi {latitude === null ? "(belum diatur)" : ""}
        </span>
        <div className="flex flex-wrap gap-2">
          <Input type="number" step="any" placeholder="Latitude" value={lat} onChange={(e) => setLat(e.target.value)} className="w-36" />
          <Input type="number" step="any" placeholder="Longitude" value={lng} onChange={(e) => setLng(e.target.value)} className="w-36" />
          <Button type="button" variant="outline" disabled={geoPending} onClick={useCurrentLocation}>
            {geoPending ? "Membaca..." : "Gunakan lokasi saya"}
          </Button>
          <Button type="button" disabled={pending} onClick={save}>
            {pending ? "Menyimpan..." : "Simpan"}
          </Button>
        </div>
        <p className="text-xs text-muted-foreground">Dipakai untuk pencarian renter berdasarkan jarak.</p>
      </CardContent>
    </Card>
  );
}
