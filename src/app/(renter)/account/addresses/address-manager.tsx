"use client";

import { useState } from "react";
import { useForm } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Card, CardContent } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Field, FieldLabel, FieldError, FieldGroup } from "@/components/ui/field";
import { createAddressAction, deleteAddressAction } from "../actions";
import { addressSchema, type AddressInput } from "../schemas";

type Address = {
  id: string;
  label: string;
  fullAddress: string;
  city: string;
  province: string;
  postalCode: string;
  isDefault: boolean;
};

export function AddressManager({ addresses }: { addresses: Address[] }) {
  const router = useRouter();
  const [pending, setPending] = useState(false);
  const form = useForm<AddressInput>({
    resolver: zodResolver(addressSchema),
    defaultValues: { label: "", fullAddress: "", city: "", province: "", postalCode: "", isDefault: false },
  });

  async function onSubmit(values: AddressInput) {
    setPending(true);
    try {
      const result = await createAddressAction(values);
      if (!result.ok) {
        toast.error(result.error.message);
        return;
      }
      form.reset();
      toast.success("Alamat berhasil ditambahkan.");
      router.refresh();
    } catch {
      // A transport/server-boundary failure (not an `ActionResult` rejection) throws instead
      // of resolving — without this, the pending state never ended and nothing told the user
      // what happened (Task 7 finding).
      toast.error("Gagal menghubungi server. Coba lagi.");
    } finally {
      setPending(false);
    }
  }

  async function onDelete(id: string) {
    setPending(true);
    try {
      const result = await deleteAddressAction(id);
      if (!result.ok) {
        toast.error(result.error.message);
        return;
      }
      toast.success("Alamat dihapus.");
      router.refresh();
    } catch {
      toast.error("Gagal menghubungi server. Coba lagi.");
    } finally {
      setPending(false);
    }
  }

  return (
    <div className="flex flex-col gap-6">
      {addresses.length === 0 ? (
        <p className="text-sm text-muted-foreground">Belum ada alamat tersimpan.</p>
      ) : (
        <div className="flex flex-col gap-3">
          {addresses.map((address) => (
            <Card key={address.id}>
              <CardContent className="flex items-start justify-between gap-4 py-4 text-sm">
                <div>
                  <div className="flex items-center gap-2 font-medium">
                    {address.label}
                    {address.isDefault && <Badge>Utama</Badge>}
                  </div>
                  <p className="text-muted-foreground">
                    {address.fullAddress}, {address.city}, {address.province} {address.postalCode}
                  </p>
                </div>
                <Button
                  variant="ghost"
                  size="sm"
                  disabled={pending}
                  onClick={() => onDelete(address.id)}
                >
                  Hapus
                </Button>
              </CardContent>
            </Card>
          ))}
        </div>
      )}

      <Card>
        <CardContent className="py-6">
          <form onSubmit={form.handleSubmit(onSubmit)} noValidate>
            <FieldGroup>
              <Field>
                <FieldLabel htmlFor="label">Label</FieldLabel>
                <Input id="label" placeholder="Rumah, Kantor, dst." {...form.register("label")} />
                <FieldError errors={[form.formState.errors.label]} />
              </Field>

              <Field>
                <FieldLabel htmlFor="fullAddress">Alamat lengkap</FieldLabel>
                <Input id="fullAddress" {...form.register("fullAddress")} />
                <FieldError errors={[form.formState.errors.fullAddress]} />
              </Field>

              <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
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
                  <FieldLabel htmlFor="postalCode">Kode pos</FieldLabel>
                  <Input id="postalCode" {...form.register("postalCode")} />
                  <FieldError errors={[form.formState.errors.postalCode]} />
                </Field>
              </div>

              <label className="flex items-center gap-2 text-sm">
                <input type="checkbox" className="size-4" {...form.register("isDefault")} />
                Jadikan alamat utama
              </label>

              <Button type="submit" disabled={pending} className="w-fit">
                {pending ? "Menyimpan..." : "Tambah alamat"}
              </Button>
            </FieldGroup>
          </form>
        </CardContent>
      </Card>
    </div>
  );
}
