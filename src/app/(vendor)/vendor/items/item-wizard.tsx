"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { useForm, Controller } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { z } from "zod";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Checkbox } from "@/components/ui/checkbox";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import { Card, CardContent } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Field, FieldLabel, FieldError, FieldGroup, FieldDescription } from "@/components/ui/field";
import { formatRupiah } from "@/lib/money";
import {
  createItemAction,
  addItemImageAction,
  addRentalPriceTierAction,
  publishItemAction,
} from "../../actions";

export type WizardTaxonomy = {
  categories: { id: string; name: string }[];
  subcategories: { id: string; name: string; categoryId: string }[];
  units: { id: string; name: string }[];
  policies: { id: string; name: string; type: string }[];
};

export type WizardInitial = {
  id: string;
  name: string;
  isPublished: boolean;
  images: { id: string; url: string }[];
  rentalPriceTiers: { id: string; minDurationHours: number; maxDurationHours: number | null; pricePerUnit: string }[];
} | null;

const infoSchema = z.object({
  name: z.string().min(1, "Nama item wajib diisi"),
  description: z.string().optional(),
  categoryId: z.string().min(1, "Kategori wajib dipilih"),
  subcategoryId: z.string().min(1, "Sub-kategori wajib dipilih"),
  unitId: z.string().min(1, "Satuan wajib dipilih"),
  cancellationPolicyId: z.string().min(1, "Kebijakan pembatalan wajib dipilih"),
  quantity: z.number().int().positive("Jumlah harus lebih dari 0"),
  deposit: z.string().regex(/^\d+$/, "Harus berupa angka bulat non-negatif"),
  replacementValue: z.string().regex(/^\d+$/, "Harus berupa angka bulat non-negatif"),
  operatorIncluded: z.boolean().optional(),
  weightKg: z.number().positive("Berat harus lebih dari 0"),
  volumeM3: z.number().positive("Volume harus lebih dari 0"),
  bookingType: z.enum(["instant", "standard", "delay"]),
});
type InfoInput = z.infer<typeof infoSchema>;

const imageSchema = z.object({ url: z.string().url("URL tidak valid") });
type ImageInput = z.infer<typeof imageSchema>;

const tierSchema = z.object({
  minDurationHours: z.number().int().positive(),
  // Left as a plain string (converted in the submit handler, not here): `valueAsNumber`
  // turns an empty OPTIONAL field into `NaN` rather than `undefined`, and reconciling that
  // through `zodResolver`'s input/output split fights the resolver's generics for no real
  // benefit on one field.
  maxDurationHours: z
    .string()
    .optional()
    .refine((value) => !value || /^\d+$/.test(value), "Harus berupa angka bulat positif"),
  pricePerUnit: z.string().regex(/^\d+$/, "Harus berupa angka bulat non-negatif"),
});
type TierInput = z.infer<typeof tierSchema>;

export function ItemWizard({
  storeId,
  storeIsActive,
  taxonomy,
  initial,
}: {
  storeId: string;
  storeIsActive: boolean;
  taxonomy: WizardTaxonomy;
  initial: WizardInitial;
}) {
  const router = useRouter();
  const [itemId, setItemId] = useState<string | null>(initial?.id ?? null);
  const [images, setImages] = useState(initial?.images ?? []);
  const [tiers, setTiers] = useState(initial?.rentalPriceTiers ?? []);
  const [published, setPublished] = useState(initial?.isPublished ?? false);
  const [pending, setPending] = useState(false);

  if (published) {
    return (
      <Card>
        <CardContent className="flex flex-col gap-2 py-6">
          <Badge variant="success" className="w-fit">Terpublikasi</Badge>
          <p className="text-sm text-muted-foreground">Item ini sudah aktif dan bisa disewa.</p>
        </CardContent>
      </Card>
    );
  }

  if (!itemId) {
    return (
      <InfoStep
        storeId={storeId}
        taxonomy={taxonomy}
        pending={pending}
        setPending={setPending}
        onDone={(id) => {
          setItemId(id);
          router.refresh();
        }}
      />
    );
  }

  if (images.length === 0) {
    return (
      <ImageStep
        itemId={itemId}
        images={images}
        pending={pending}
        setPending={setPending}
        onAdded={(image) => setImages((prev) => [...prev, image])}
      />
    );
  }

  if (tiers.length === 0) {
    return (
      <TierStep
        itemId={itemId}
        tiers={tiers}
        pending={pending}
        setPending={setPending}
        onAdded={(tier) => setTiers((prev) => [...prev, tier])}
      />
    );
  }

  return (
    <PublishStep
      itemId={itemId}
      storeIsActive={storeIsActive}
      pending={pending}
      onAddMoreImages={() => setImages([])}
      onAddMoreTiers={() => setTiers([])}
      onPublish={async () => {
        setPending(true);
        try {
          const result = await publishItemAction(itemId);
          if (!result.ok) {
            toast.error(result.error.message);
            return;
          }
          toast.success("Item berhasil dipublikasikan.");
          setPublished(true);
          router.push("/vendor/items");
          router.refresh();
        } catch {
          toast.error("Gagal menghubungi server. Coba lagi.");
        } finally {
          setPending(false);
        }
      }}
    />
  );
}

function InfoStep({
  storeId,
  taxonomy,
  pending,
  setPending,
  onDone,
}: {
  storeId: string;
  taxonomy: WizardTaxonomy;
  pending: boolean;
  setPending: (value: boolean) => void;
  onDone: (itemId: string) => void;
}) {
  const form = useForm<InfoInput>({
    resolver: zodResolver(infoSchema),
    defaultValues: {
      name: "",
      description: "",
      categoryId: "",
      subcategoryId: "",
      unitId: "",
      cancellationPolicyId: "",
      quantity: 1,
      deposit: "0",
      replacementValue: "0",
      operatorIncluded: false,
      weightKg: 1,
      volumeM3: 0.01,
      bookingType: "standard",
    },
  });
  const selectedCategoryId = form.watch("categoryId");
  const availableSubcategories = taxonomy.subcategories.filter((sub) => sub.categoryId === selectedCategoryId);

  async function onSubmit(values: InfoInput) {
    setPending(true);
    try {
      const result = await createItemAction({ storeId, ...values });
      if (!result.ok) {
        toast.error(result.error.message);
        return;
      }
      toast.success("Info item tersimpan. Lanjut tambah gambar.");
      onDone(result.value.itemId);
    } catch {
      toast.error("Gagal menghubungi server. Coba lagi.");
    } finally {
      setPending(false);
    }
  }

  return (
    <Card>
      <CardContent className="py-6">
        <h2 className="mb-4 text-lg font-semibold">1. Info Item</h2>
        <form onSubmit={form.handleSubmit(onSubmit)} noValidate>
          <FieldGroup>
            <Field>
              <FieldLabel htmlFor="name">Nama item</FieldLabel>
              <Input id="name" {...form.register("name")} />
              <FieldError errors={[form.formState.errors.name]} />
            </Field>

            <Field>
              <FieldLabel htmlFor="description">Deskripsi</FieldLabel>
              <Textarea id="description" rows={3} {...form.register("description")} />
            </Field>

            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
              <Field>
                <FieldLabel htmlFor="categoryId">Kategori</FieldLabel>
                <select
                  id="categoryId"
                  className="h-8 w-full rounded-lg border border-input bg-transparent px-2.5 text-sm outline-none focus-visible:border-ring"
                  {...form.register("categoryId")}
                >
                  <option value="">Pilih kategori</option>
                  {taxonomy.categories.map((cat) => (
                    <option key={cat.id} value={cat.id}>
                      {cat.name}
                    </option>
                  ))}
                </select>
                <FieldError errors={[form.formState.errors.categoryId]} />
              </Field>
              <Field>
                <FieldLabel htmlFor="subcategoryId">Sub-kategori</FieldLabel>
                <select
                  id="subcategoryId"
                  className="h-8 w-full rounded-lg border border-input bg-transparent px-2.5 text-sm outline-none focus-visible:border-ring disabled:opacity-50"
                  disabled={!selectedCategoryId}
                  {...form.register("subcategoryId")}
                >
                  <option value="">Pilih sub-kategori</option>
                  {availableSubcategories.map((sub) => (
                    <option key={sub.id} value={sub.id}>
                      {sub.name}
                    </option>
                  ))}
                </select>
                <FieldError errors={[form.formState.errors.subcategoryId]} />
              </Field>
            </div>

            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
              <Field>
                <FieldLabel htmlFor="unitId">Satuan</FieldLabel>
                <select
                  id="unitId"
                  className="h-8 w-full rounded-lg border border-input bg-transparent px-2.5 text-sm outline-none focus-visible:border-ring"
                  {...form.register("unitId")}
                >
                  <option value="">Pilih satuan</option>
                  {taxonomy.units.map((u) => (
                    <option key={u.id} value={u.id}>
                      {u.name}
                    </option>
                  ))}
                </select>
                <FieldError errors={[form.formState.errors.unitId]} />
              </Field>
              <Field>
                <FieldLabel htmlFor="cancellationPolicyId">Kebijakan pembatalan</FieldLabel>
                <select
                  id="cancellationPolicyId"
                  className="h-8 w-full rounded-lg border border-input bg-transparent px-2.5 text-sm outline-none focus-visible:border-ring"
                  {...form.register("cancellationPolicyId")}
                >
                  <option value="">Pilih kebijakan</option>
                  {taxonomy.policies.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.name}
                    </option>
                  ))}
                </select>
                <FieldError errors={[form.formState.errors.cancellationPolicyId]} />
              </Field>
            </div>

            <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
              <Field>
                <FieldLabel htmlFor="quantity">Jumlah unit</FieldLabel>
                <Input id="quantity" type="number" min={1} {...form.register("quantity", { valueAsNumber: true })} />
                <FieldError errors={[form.formState.errors.quantity]} />
              </Field>
              <Field>
                <FieldLabel htmlFor="weightKg">Berat (kg)</FieldLabel>
                <Input id="weightKg" type="number" step="0.1" min={0.1} {...form.register("weightKg", { valueAsNumber: true })} />
                <FieldError errors={[form.formState.errors.weightKg]} />
              </Field>
              <Field>
                <FieldLabel htmlFor="volumeM3">Volume (m³)</FieldLabel>
                <Input id="volumeM3" type="number" step="0.001" min={0.001} {...form.register("volumeM3", { valueAsNumber: true })} />
                <FieldError errors={[form.formState.errors.volumeM3]} />
              </Field>
            </div>

            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
              <Field>
                <FieldLabel htmlFor="deposit">Deposit (Rp)</FieldLabel>
                <Input id="deposit" inputMode="numeric" {...form.register("deposit")} />
                <FieldError errors={[form.formState.errors.deposit]} />
              </Field>
              <Field>
                <FieldLabel htmlFor="replacementValue">Nilai penggantian (Rp)</FieldLabel>
                <Input id="replacementValue" inputMode="numeric" {...form.register("replacementValue")} />
                <FieldError errors={[form.formState.errors.replacementValue]} />
              </Field>
            </div>

            <Field>
              <FieldLabel>Tipe booking</FieldLabel>
              <Controller
                control={form.control}
                name="bookingType"
                render={({ field }) => (
                  <RadioGroup value={field.value} onValueChange={field.onChange} className="grid-cols-3">
                    <Label className="rounded-lg border border-input px-3 py-2">
                      <RadioGroupItem value="instant" /> Instan
                    </Label>
                    <Label className="rounded-lg border border-input px-3 py-2">
                      <RadioGroupItem value="standard" /> Standar
                    </Label>
                    <Label className="rounded-lg border border-input px-3 py-2">
                      <RadioGroupItem value="delay" /> Delay
                    </Label>
                  </RadioGroup>
                )}
              />
            </Field>

            <Label className="flex items-center gap-2 text-sm">
              <Controller
                control={form.control}
                name="operatorIncluded"
                render={({ field }) => (
                  <Checkbox checked={field.value} onCheckedChange={(v) => field.onChange(Boolean(v))} />
                )}
              />
              Termasuk operator (biaya vendor 3% alih-alih 10%)
            </Label>

            <Button type="submit" disabled={pending} className="w-fit">
              {pending ? "Menyimpan..." : "Lanjut ke gambar"}
            </Button>
          </FieldGroup>
        </form>
      </CardContent>
    </Card>
  );
}

function ImageStep({
  itemId,
  images,
  pending,
  setPending,
  onAdded,
}: {
  itemId: string;
  images: { id: string; url: string }[];
  pending: boolean;
  setPending: (value: boolean) => void;
  onAdded: (image: { id: string; url: string }) => void;
}) {
  const form = useForm<ImageInput>({ resolver: zodResolver(imageSchema), defaultValues: { url: "" } });

  async function onSubmit(values: ImageInput) {
    setPending(true);
    try {
      const result = await addItemImageAction({ itemId, url: values.url });
      if (!result.ok) {
        toast.error(result.error.message);
        return;
      }
      onAdded({ id: crypto.randomUUID(), url: values.url });
      form.reset();
    } catch {
      toast.error("Gagal menghubungi server. Coba lagi.");
    } finally {
      setPending(false);
    }
  }

  return (
    <Card>
      <CardContent className="flex flex-col gap-4 py-6">
        <h2 className="text-lg font-semibold">2. Gambar Item</h2>
        <FieldDescription>Belum ada penyimpanan file di M1 — tempel link gambar yang sudah dihosting.</FieldDescription>

        {images.length > 0 && (
          <ul className="flex flex-col gap-1 text-xs text-muted-foreground">
            {images.map((image) => (
              <li key={image.id} className="truncate">
                {image.url}
              </li>
            ))}
          </ul>
        )}

        <form onSubmit={form.handleSubmit(onSubmit)} noValidate className="flex flex-col gap-2">
          <div className="flex gap-2">
            <Input type="url" placeholder="https://..." {...form.register("url")} />
            <Button type="submit" disabled={pending}>
              {pending ? "Menambah..." : "Tambah"}
            </Button>
          </div>
          <FieldError errors={[form.formState.errors.url]} />
        </form>
      </CardContent>
    </Card>
  );
}

function TierStep({
  itemId,
  tiers,
  pending,
  setPending,
  onAdded,
}: {
  itemId: string;
  tiers: { id: string; minDurationHours: number; maxDurationHours: number | null; pricePerUnit: string }[];
  pending: boolean;
  setPending: (value: boolean) => void;
  onAdded: (tier: { id: string; minDurationHours: number; maxDurationHours: number | null; pricePerUnit: string }) => void;
}) {
  const form = useForm<TierInput>({
    resolver: zodResolver(tierSchema),
    defaultValues: { minDurationHours: 24, maxDurationHours: "", pricePerUnit: "0" },
  });

  async function onSubmit(values: TierInput) {
    const maxDurationHours = values.maxDurationHours ? Number(values.maxDurationHours) : undefined;

    setPending(true);
    try {
      const result = await addRentalPriceTierAction({
        itemId,
        minDurationHours: values.minDurationHours,
        maxDurationHours,
        pricePerUnit: values.pricePerUnit,
      });
      if (!result.ok) {
        toast.error(result.error.message);
        return;
      }
      onAdded({
        id: crypto.randomUUID(),
        minDurationHours: values.minDurationHours,
        maxDurationHours: maxDurationHours ?? null,
        pricePerUnit: values.pricePerUnit,
      });
      form.reset({ minDurationHours: 24, maxDurationHours: "", pricePerUnit: "0" });
    } catch {
      toast.error("Gagal menghubungi server. Coba lagi.");
    } finally {
      setPending(false);
    }
  }

  return (
    <Card>
      <CardContent className="flex flex-col gap-4 py-6">
        <h2 className="text-lg font-semibold">3. Tarif Sewa</h2>

        {tiers.length > 0 && (
          <table className="w-full text-sm">
            <tbody>
              {tiers.map((tier) => (
                <tr key={tier.id} className="border-b border-border last:border-0">
                  <td className="py-1 text-muted-foreground">
                    {tier.minDurationHours}
                    {tier.maxDurationHours ? `–${tier.maxDurationHours}` : "+"} jam
                  </td>
                  <td className="py-1 text-right font-medium">{formatRupiah(BigInt(tier.pricePerUnit))}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}

        <form onSubmit={form.handleSubmit(onSubmit)} noValidate>
          <FieldGroup>
            <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
              <Field>
                <FieldLabel htmlFor="minDurationHours">Durasi minimum (jam)</FieldLabel>
                <Input id="minDurationHours" type="number" {...form.register("minDurationHours", { valueAsNumber: true })} />
                <FieldError errors={[form.formState.errors.minDurationHours]} />
              </Field>
              <Field>
                <FieldLabel htmlFor="maxDurationHours">Durasi maksimum (jam, opsional)</FieldLabel>
                <Input id="maxDurationHours" type="number" {...form.register("maxDurationHours")} />
                <FieldError errors={[form.formState.errors.maxDurationHours]} />
              </Field>
              <Field>
                <FieldLabel htmlFor="pricePerUnit">Harga per satuan (Rp)</FieldLabel>
                <Input id="pricePerUnit" inputMode="numeric" {...form.register("pricePerUnit")} />
                <FieldError errors={[form.formState.errors.pricePerUnit]} />
              </Field>
            </div>
            <Button type="submit" disabled={pending} className="w-fit">
              {pending ? "Menambah..." : "Tambah tarif"}
            </Button>
          </FieldGroup>
        </form>
      </CardContent>
    </Card>
  );
}

function PublishStep({
  itemId,
  storeIsActive,
  pending,
  onAddMoreImages,
  onAddMoreTiers,
  onPublish,
}: {
  itemId: string;
  storeIsActive: boolean;
  pending: boolean;
  onAddMoreImages: () => void;
  onAddMoreTiers: () => void;
  onPublish: () => void;
}) {
  void itemId;
  return (
    <Card>
      <CardContent className="flex flex-col gap-4 py-6">
        <h2 className="text-lg font-semibold">4. Publikasikan</h2>
        <ul className="flex flex-col gap-2 text-sm">
          <li className="flex items-center gap-2">
            <Badge variant="success">✓</Badge> Gambar ditambahkan
            <button type="button" className="ml-auto text-xs text-primary hover:underline" onClick={onAddMoreImages}>
              Tambah lagi
            </button>
          </li>
          <li className="flex items-center gap-2">
            <Badge variant="success">✓</Badge> Tarif sewa ditambahkan
            <button type="button" className="ml-auto text-xs text-primary hover:underline" onClick={onAddMoreTiers}>
              Tambah lagi
            </button>
          </li>
          <li className="flex items-center gap-2">
            <Badge variant={storeIsActive ? "success" : "destructive"}>{storeIsActive ? "✓" : "✕"}</Badge>
            Toko aktif
          </li>
        </ul>
        <Button disabled={pending || !storeIsActive} onClick={onPublish} className="w-fit">
          {pending ? "Mempublikasikan..." : "Publikasikan item"}
        </Button>
      </CardContent>
    </Card>
  );
}
