"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { createCategoryAction } from "./actions";

export function CategoryForm() {
  const router = useRouter();
  const [name, setName] = useState("");
  const [pending, setPending] = useState(false);

  async function onSubmit(e: React.FormEvent) {
    e.preventDefault();
    setPending(true);
    const result = await createCategoryAction({ name });
    setPending(false);
    if (!result.ok) {
      toast.error(result.error.message);
      return;
    }
    toast.success("Kategori dibuat.");
    setName("");
    router.refresh();
  }

  return (
    <form onSubmit={onSubmit} className="flex items-end gap-2">
      <div className="flex flex-col gap-1">
        <label htmlFor="category-name" className="text-xs text-muted-foreground">
          Nama kategori baru
        </label>
        <Input id="category-name" value={name} onChange={(e) => setName(e.target.value)} className="w-64" />
      </div>
      <Button type="submit" disabled={pending || name.trim() === ""}>
        {pending ? "Menambah..." : "Tambah kategori"}
      </Button>
    </form>
  );
}
