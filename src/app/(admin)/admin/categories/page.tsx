import type { Metadata } from "next";
import { db } from "@/db/client";
import { requireRole } from "@/lib/session";
import { listCategoriesWithSubcategories } from "@/modules/catalog/queries";
import { EmptyState } from "@/components/renthub/empty-state";
import { CategoryForm } from "./category-form";
import { SubcategoryForm } from "./subcategory-form";
import { CategoryList } from "./category-list";

export const metadata: Metadata = {
  title: "Kategori — Admin RentHub",
  robots: { index: false, follow: false },
};

export default async function AdminCategoriesPage() {
  await requireRole("admin");
  const categories = await listCategoriesWithSubcategories(db);

  return (
    <div className="flex flex-col gap-8">
      <div>
        <h1 className="text-2xl font-semibold">Kategori</h1>
        <p className="text-sm text-muted-foreground">
          Master kategori/sub-kategori dipakai lintas vendor — berbeda dari item wizard vendor di Fase 2.
        </p>
      </div>

      <CategoryForm />
      <SubcategoryForm categories={categories.map((c) => ({ id: c.id, name: c.name }))} />

      {categories.length === 0 ? (
        <EmptyState title="Belum ada kategori" />
      ) : (
        <CategoryList categories={categories} />
      )}
    </div>
  );
}
