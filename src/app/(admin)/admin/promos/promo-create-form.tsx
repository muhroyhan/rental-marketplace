"use client";

import { useState } from "react";
import { useForm } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { z } from "zod";
import { toast } from "sonner";
import { useRouter } from "next/navigation";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Card, CardContent } from "@/components/ui/card";
import { Field, FieldLabel, FieldError, FieldGroup } from "@/components/ui/field";
import { createPromoCodeAction } from "./actions";

/** `valueAsNumber` turns an empty optional input into `NaN`, not `undefined` — normalise before validating. */
function optionalPositiveInt(max?: number) {
  return z.preprocess(
    (v) => (typeof v === "number" && Number.isNaN(v) ? undefined : v),
    max !== undefined ? z.number().int().min(0).max(max).optional() : z.number().int().positive().optional(),
  );
}

const schema = z.object({
  code: z.string().min(1, "Kode wajib diisi"),
  type: z.enum(["percent", "fixed"]),
  scope: z.enum(["all", "store", "category", "delivery"]),
  status: z.preprocess(
    (v) => (v === "" ? undefined : v),
    z.enum(["scheduled", "active", "expired", "disabled"]).optional(),
  ),
  value: z.string().regex(/^\d+$/, "Harus angka bulat"),
  maxDiscount: z.string().optional(),
  minTransaction: z.string().optional(),
  quota: optionalPositiveInt(),
  perUserLimit: optionalPositiveInt(),
  platformBornePercent: optionalPositiveInt(100),
  startsAt: z.string().min(1, "Wajib diisi"),
  endsAt: z.string().min(1, "Wajib diisi"),
});

const selectClass =
  "h-8 w-full rounded-lg border border-input bg-transparent px-2.5 text-sm outline-none focus-visible:border-ring";

export function PromoCreateForm({
  stores,
  categories,
}: {
  stores: { id: string; name: string; city: string }[];
  categories: { id: string; name: string }[];
}) {
  const router = useRouter();
  const [pending, setPending] = useState(false);
  const [storeIds, setStoreIds] = useState<string[]>([]);
  const [categoryIds, setCategoryIds] = useState<string[]>([]);
  // `z.preprocess` fields (quota/status/...) make the resolver's raw INPUT type `unknown`
  // for those keys — RHF 7's three-generic `useForm` form separates that raw shape
  // (`z.input`, used for register/defaultValues) from the parsed shape `handleSubmit`
  // actually hands to `onSubmit` (`z.output`), which is what `createPromoCodeAction` expects.
  const form = useForm<z.input<typeof schema>, unknown, z.output<typeof schema>>({
    resolver: zodResolver(schema),
    defaultValues: { code: "", type: "percent", scope: "all", value: "10", startsAt: "", endsAt: "" },
  });
  const scope = form.watch("scope");

  function toggle(list: string[], setList: (v: string[]) => void, id: string) {
    setList(list.includes(id) ? list.filter((x) => x !== id) : [...list, id]);
  }

  async function onSubmit(values: z.output<typeof schema>) {
    if (values.scope === "store" && storeIds.length === 0) {
      toast.error("Pilih minimal satu toko untuk scope 'store'");
      return;
    }
    if (values.scope === "category" && categoryIds.length === 0) {
      toast.error("Pilih minimal satu kategori untuk scope 'category'");
      return;
    }

    setPending(true);
    const result = await createPromoCodeAction({
      ...values,
      storeIds: values.scope === "store" ? storeIds : undefined,
      categoryIds: values.scope === "category" ? categoryIds : undefined,
    });
    setPending(false);
    if (!result.ok) {
      toast.error(result.error.message);
      return;
    }
    toast.success("Promo dibuat.");
    form.reset();
    setStoreIds([]);
    setCategoryIds([]);
    router.refresh();
  }

  return (
    <Card>
      <CardContent className="py-4">
        <form onSubmit={form.handleSubmit(onSubmit)} noValidate>
          <FieldGroup>
            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
              <Field>
                <FieldLabel htmlFor="code">Kode</FieldLabel>
                <Input id="code" {...form.register("code")} />
                <FieldError errors={[form.formState.errors.code]} />
              </Field>
              <Field>
                <FieldLabel htmlFor="value">
                  Nilai (persen jika type=percent, rupiah jika type=fixed)
                </FieldLabel>
                <Input id="value" inputMode="numeric" {...form.register("value")} />
                <FieldError errors={[form.formState.errors.value]} />
              </Field>
            </div>

            <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
              <Field>
                <FieldLabel htmlFor="type">Tipe</FieldLabel>
                <select id="type" className={selectClass} {...form.register("type")}>
                  <option value="percent">Persen</option>
                  <option value="fixed">Nominal tetap</option>
                </select>
              </Field>
              <Field>
                <FieldLabel htmlFor="scope">Scope</FieldLabel>
                <select id="scope" className={selectClass} {...form.register("scope")}>
                  <option value="all">Semua</option>
                  <option value="store">Toko tertentu</option>
                  <option value="category">Kategori tertentu</option>
                  <option value="delivery">Ongkir</option>
                </select>
              </Field>
              <Field>
                <FieldLabel htmlFor="status">Status</FieldLabel>
                <select id="status" className={selectClass} {...form.register("status")}>
                  <option value="">(default: scheduled)</option>
                  <option value="scheduled">Scheduled</option>
                  <option value="active">Active</option>
                  <option value="disabled">Disabled</option>
                </select>
              </Field>
            </div>

            {scope === "store" && (
              <Field>
                <FieldLabel>Toko (pilih minimal satu)</FieldLabel>
                {stores.length === 0 ? (
                  <p className="text-sm text-muted-foreground">Belum ada toko terdaftar.</p>
                ) : (
                  <div className="flex max-h-40 flex-col gap-1 overflow-y-auto rounded-lg border border-input p-2">
                    {stores.map((s) => (
                      <label key={s.id} className="flex items-center gap-2 text-sm">
                        <input
                          type="checkbox"
                          checked={storeIds.includes(s.id)}
                          onChange={() => toggle(storeIds, setStoreIds, s.id)}
                        />
                        {s.name} <span className="text-xs text-muted-foreground">({s.city})</span>
                      </label>
                    ))}
                  </div>
                )}
              </Field>
            )}

            {scope === "category" && (
              <Field>
                <FieldLabel>Kategori (pilih minimal satu)</FieldLabel>
                {categories.length === 0 ? (
                  <p className="text-sm text-muted-foreground">Belum ada kategori terdaftar.</p>
                ) : (
                  <div className="flex max-h-40 flex-col gap-1 overflow-y-auto rounded-lg border border-input p-2">
                    {categories.map((c) => (
                      <label key={c.id} className="flex items-center gap-2 text-sm">
                        <input
                          type="checkbox"
                          checked={categoryIds.includes(c.id)}
                          onChange={() => toggle(categoryIds, setCategoryIds, c.id)}
                        />
                        {c.name}
                      </label>
                    ))}
                  </div>
                )}
              </Field>
            )}

            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
              <Field>
                <FieldLabel htmlFor="startsAt">Mulai</FieldLabel>
                <Input id="startsAt" type="datetime-local" {...form.register("startsAt")} />
                <FieldError errors={[form.formState.errors.startsAt]} />
              </Field>
              <Field>
                <FieldLabel htmlFor="endsAt">Berakhir</FieldLabel>
                <Input id="endsAt" type="datetime-local" {...form.register("endsAt")} />
                <FieldError errors={[form.formState.errors.endsAt]} />
              </Field>
            </div>

            <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
              <Field>
                <FieldLabel htmlFor="maxDiscount">Cap diskon (rupiah, opsional)</FieldLabel>
                <Input id="maxDiscount" inputMode="numeric" {...form.register("maxDiscount")} />
              </Field>
              <Field>
                <FieldLabel htmlFor="minTransaction">Min transaksi (rupiah, opsional)</FieldLabel>
                <Input id="minTransaction" inputMode="numeric" {...form.register("minTransaction")} />
              </Field>
              <Field>
                <FieldLabel htmlFor="platformBornePercent">% ditanggung platform (default 100)</FieldLabel>
                <Input
                  id="platformBornePercent"
                  type="number"
                  min={0}
                  max={100}
                  {...form.register("platformBornePercent", { valueAsNumber: true })}
                />
              </Field>
            </div>

            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
              <Field>
                <FieldLabel htmlFor="quota">Kuota total (opsional)</FieldLabel>
                <Input id="quota" type="number" min={1} {...form.register("quota", { valueAsNumber: true })} />
              </Field>
              <Field>
                <FieldLabel htmlFor="perUserLimit">Limit per pengguna (opsional)</FieldLabel>
                <Input
                  id="perUserLimit"
                  type="number"
                  min={1}
                  {...form.register("perUserLimit", { valueAsNumber: true })}
                />
              </Field>
            </div>

            <Button type="submit" disabled={pending} className="w-fit">
              {pending ? "Membuat..." : "Buat promo"}
            </Button>
          </FieldGroup>
        </form>
      </CardContent>
    </Card>
  );
}
