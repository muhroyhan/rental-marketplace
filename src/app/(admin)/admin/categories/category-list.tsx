"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import { Card, CardContent } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { deleteCategoryAction, deleteSubcategoryAction, updateCategoryAction, updateSubcategoryAction } from "./actions";

type CategoryRow = {
  id: string;
  name: string;
  slug: string;
  subcategories: { id: string; name: string; slug: string }[];
};

export function CategoryList({ categories }: { categories: CategoryRow[] }) {
  const router = useRouter();
  const [pendingId, setPendingId] = useState<string | null>(null);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [name, setName] = useState("");

  async function save(id: string, subcategory = false) {
    setPendingId(id);
    const result = subcategory
      ? await updateSubcategoryAction({ subcategoryId: id, name })
      : await updateCategoryAction({ categoryId: id, name });
    setPendingId(null);
    if (!result.ok) return toast.error(result.error.message);
    toast.success("Nama diperbarui.");
    setEditingId(null);
    router.refresh();
  }

  async function removeCategory(id: string) {
    setPendingId(id);
    const result = await deleteCategoryAction(id);
    setPendingId(null);
    if (!result.ok) {
      toast.error(result.error.message);
      return;
    }
    toast.success("Kategori dihapus.");
    router.refresh();
  }

  async function removeSubcategory(id: string) {
    setPendingId(id);
    const result = await deleteSubcategoryAction(id);
    setPendingId(null);
    if (!result.ok) {
      toast.error(result.error.message);
      return;
    }
    toast.success("Sub-kategori dihapus.");
    router.refresh();
  }

  return (
    <div className="flex flex-col gap-3">
      {categories.map((cat) => (
        <Card key={cat.id}>
          <CardContent className="flex flex-col gap-2 py-3">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2">
                {editingId === cat.id ? <input className="h-8 rounded-lg border border-input px-2" value={name} onChange={(e) => setName(e.target.value)} /> : <span className="font-medium">{cat.name}</span>}
                <span className="ml-2 text-xs text-muted-foreground">/{cat.slug}</span>
              </div>
              <div className="flex gap-2">
                {editingId === cat.id ? <Button variant="outline" size="sm" disabled={pendingId === cat.id || name.trim() === ""} onClick={() => save(cat.id)}>Simpan</Button> : <Button variant="outline" size="sm" onClick={() => { setEditingId(cat.id); setName(cat.name); }}>Edit</Button>}
                <Button variant="outline" size="sm" disabled={pendingId === cat.id} onClick={() => removeCategory(cat.id)}>Hapus</Button>
              </div>
            </div>
            {cat.subcategories.length > 0 && (
              <div className="flex flex-col gap-1 border-t border-border pt-2">
                {cat.subcategories.map((sub) => (
                  <div key={sub.id} className="flex items-center justify-between text-sm">
                    <span className="flex items-center gap-2">
                      {editingId === sub.id ? <input className="h-8 rounded-lg border border-input px-2" value={name} onChange={(e) => setName(e.target.value)} /> : sub.name} <span className="text-xs text-muted-foreground">/{sub.slug}</span>
                    </span>
                    <div className="flex gap-2">
                      {editingId === sub.id ? <Button variant="outline" size="sm" disabled={pendingId === sub.id || name.trim() === ""} onClick={() => save(sub.id, true)}>Simpan</Button> : <Button variant="ghost" size="sm" onClick={() => { setEditingId(sub.id); setName(sub.name); }}>Edit</Button>}
                      <Button variant="ghost" size="sm" disabled={pendingId === sub.id} onClick={() => removeSubcategory(sub.id)}>Hapus</Button>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </CardContent>
        </Card>
      ))}
    </div>
  );
}
