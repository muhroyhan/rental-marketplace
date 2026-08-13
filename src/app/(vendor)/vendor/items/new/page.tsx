import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { db } from "@/db/client";
import { requireSession } from "@/lib/session";
import {
  listStoresForOwner,
  listCategories,
  listSubcategories,
  listUnits,
  listCancellationPolicies,
} from "@/modules/catalog/queries";
import { ItemWizard } from "../item-wizard";

export const metadata: Metadata = {
  title: "Tambah Item — RentHub",
  robots: { index: false, follow: false },
};

export default async function NewItemPage() {
  const session = await requireSession();
  const stores = await listStoresForOwner(db, session.user.id);
  if (stores.length === 0) redirect("/vendor/stores/new");
  const storeRow = stores[0];

  const [categories, units, policies] = await Promise.all([
    listCategories(db),
    listUnits(db),
    listCancellationPolicies(db),
  ]);
  // Categories are few (plan §14's "kategori statis/kecil") — flattened once here rather
  // than adding a client round-trip per category selection.
  const subcategoryLists = await Promise.all(categories.map((cat) => listSubcategories(db, cat.id)));
  const subcategories = subcategoryLists.flat();

  return (
    <div className="flex flex-col gap-6">
      <h1 className="text-2xl font-semibold">Tambah Item</h1>
      <ItemWizard
        storeId={storeRow.id}
        storeIsActive={storeRow.isActive}
        taxonomy={{ categories, subcategories, units, policies }}
        initial={null}
      />
    </div>
  );
}
