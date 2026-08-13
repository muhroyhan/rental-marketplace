"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { createSubcategoryAction } from "./actions";

const selectClass =
  "h-8 w-full rounded-lg border border-input bg-transparent px-2.5 text-sm outline-none focus-visible:border-ring";

export function SubcategoryForm({ categories }: { categories: { id: string; name: string }[] }) {
  const router = useRouter();
  const [categoryId, setCategoryId] = useState(categories[0]?.id ?? "");
  const [name, setName] = useState("");
  const [pending, setPending] = useState(false);

  async function onSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!categoryId) return;
    setPending(true);
    const result = await createSubcategoryAction({ categoryId, name });
    setPending(false);
    if (!result.ok) {
      toast.error(result.error.message);
      return;
    }
    toast.success("Sub-kategori dibuat.");
    setName("");
    router.refresh();
  }

  if (categories.length === 0) {
    return <p className="text-sm text-muted-foreground">Buat kategori dulu sebelum menambah sub-kategori.</p>;
  }

  return (
    <form onSubmit={onSubmit} className="flex items-end gap-2">
      <div className="flex flex-col gap-1">
        <label htmlFor="subcategory-category" className="text-xs text-muted-foreground">
          Kategori
        </label>
        <select
          id="subcategory-category"
          className={selectClass}
          value={categoryId}
          onChange={(e) => setCategoryId(e.target.value)}
        >
          {categories.map((cat) => (
            <option key={cat.id} value={cat.id}>
              {cat.name}
            </option>
          ))}
        </select>
      </div>
      <div className="flex flex-col gap-1">
        <label htmlFor="subcategory-name" className="text-xs text-muted-foreground">
          Nama sub-kategori baru
        </label>
        <Input id="subcategory-name" value={name} onChange={(e) => setName(e.target.value)} className="w-56" />
      </div>
      <Button type="submit" disabled={pending || name.trim() === ""}>
        {pending ? "Menambah..." : "Tambah sub-kategori"}
      </Button>
    </form>
  );
}
