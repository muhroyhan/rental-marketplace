"use client";

import { useState } from "react";
import { useForm } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Field, FieldLabel, FieldError, FieldGroup } from "@/components/ui/field";
import { createStoreAction, type CreateStoreInput } from "../../../actions";
import { z } from "zod";

const schema = z.object({
  name: z.string().min(1, "Nama toko wajib diisi"),
  city: z.string().min(1, "Kota wajib diisi"),
  province: z.string().min(1, "Provinsi wajib diisi"),
  latitude: z.number().min(-90, "Latitude harus -90..90").max(90, "Latitude harus -90..90").optional(),
  longitude: z.number().min(-180, "Longitude harus -180..180").max(180, "Longitude harus -180..180").optional(),
});

/**
 * `register(..., { valueAsNumber: true })` reads the native `<input type="number">`'s own
 * `valueAsNumber`, which is `NaN` — not `undefined` — for an empty field. Fed into
 * `z.number().optional()`, that `NaN` fails zod's base type check before `.optional()` ever
 * gets a say, silently blocking submit with no visible feedback (no toast, no inline error —
 * `FieldError` isn't even wired up for these two fields) the moment a vendor leaves the
 * pinpoint blank, which is exactly what the label next to it invites ("opsional — bisa diisi
 * nanti"). `setValueAs` replaces `valueAsNumber` so an empty field becomes `undefined` before
 * zod ever sees it, instead of transforming inside the schema (which would widen the
 * resolver's input type away from `CreateStoreInput`).
 */
function optionalCoordinateValue(raw: string): number | undefined {
  return raw === "" ? undefined : Number(raw);
}

export function StoreForm() {
  const router = useRouter();
  const [pending, setPending] = useState(false);
  const [geoPending, setGeoPending] = useState(false);
  const form = useForm<CreateStoreInput>({
    resolver: zodResolver(schema),
    defaultValues: { name: "", city: "", province: "" },
  });

  /** Fase 14 — "current location" fills the pinpoint, it never auto-submits: the vendor still confirms. */
  function useCurrentLocation() {
    if (!("geolocation" in navigator)) {
      toast.error("Perangkat ini tidak mendukung geolokasi");
      return;
    }
    setGeoPending(true);
    navigator.geolocation.getCurrentPosition(
      (position) => {
        form.setValue("latitude", position.coords.latitude);
        form.setValue("longitude", position.coords.longitude);
        setGeoPending(false);
        toast.success("Lokasi saat ini terisi — periksa lalu simpan.");
      },
      () => {
        setGeoPending(false);
        toast.error("Gagal membaca lokasi — izin ditolak atau tidak tersedia");
      },
    );
  }

  async function onSubmit(values: CreateStoreInput) {
    setPending(true);
    const result = await createStoreAction(values);
    setPending(false);
    if (!result.ok) {
      toast.error(result.error.message);
      return;
    }
    toast.success("Toko berhasil dibuat.");
    router.push("/vendor/dashboard");
    router.refresh();
  }

  return (
    <form onSubmit={form.handleSubmit(onSubmit)} noValidate>
      <FieldGroup>
        <Field>
          <FieldLabel htmlFor="name">Nama toko</FieldLabel>
          <Input id="name" {...form.register("name")} />
          <FieldError errors={[form.formState.errors.name]} />
        </Field>
        <Field>
          <FieldLabel htmlFor="city">Kota</FieldLabel>
          <Input id="city" {...form.register("city")} />
          <FieldError errors={[form.formState.errors.city]} />
        </Field>
        <Field>
          <FieldLabel htmlFor="province">Provinsi</FieldLabel>
          <Input id="province" {...form.register("province")} />
          <FieldError errors={[form.formState.errors.province]} />
        </Field>

        <Field>
          <FieldLabel>Pinpoint lokasi (opsional — bisa diisi nanti dari dashboard)</FieldLabel>
          <div className="flex gap-2">
            <Input
              type="number"
              step="any"
              placeholder="Latitude"
              {...form.register("latitude", { setValueAs: optionalCoordinateValue })}
            />
            <Input
              type="number"
              step="any"
              placeholder="Longitude"
              {...form.register("longitude", { setValueAs: optionalCoordinateValue })}
            />
            <Button type="button" variant="outline" disabled={geoPending} onClick={useCurrentLocation}>
              {geoPending ? "Membaca..." : "Gunakan lokasi saya"}
            </Button>
          </div>
          <p className="text-xs text-muted-foreground">Dipakai untuk pencarian berdasarkan jarak (Fase 14).</p>
          <FieldError errors={[form.formState.errors.latitude]} />
          <FieldError errors={[form.formState.errors.longitude]} />
        </Field>

        <Button type="submit" disabled={pending} className="w-fit">
          {pending ? "Membuat toko..." : "Buat toko"}
        </Button>
      </FieldGroup>
    </form>
  );
}
