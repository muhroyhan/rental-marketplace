import type { Metadata } from "next";
import { notFound, redirect } from "next/navigation";
import { db } from "@/db/client";
import { requireSession } from "@/lib/session";
import {
  listStoresForOwner,
  getItemForEdit,
  listCategories,
  listSubcategories,
  listUnits,
  listCancellationPolicies,
} from "@/modules/catalog/queries";
import { ItemWizard } from "../../item-wizard";
import { BlockSlotForm } from "./block-slot-form";

export const metadata: Metadata = {
  title: "Edit Item — RentHub",
  robots: { index: false, follow: false },
};

type Props = { params: Promise<{ itemId: string }> };

export default async function EditItemPage({ params }: Props) {
  const { itemId } = await params;
  const session = await requireSession();
  const stores = await listStoresForOwner(db, session.user.id);
  if (stores.length === 0) redirect("/vendor/stores/new");
  const storeRow = stores[0];

  const itemState = await getItemForEdit(db, itemId);
  // Ownership check: `getItemForEdit` is a plain read by id, not scoped to a vendor —
  // never render another vendor's item just because the id was guessed.
  if (!itemState || itemState.storeId !== storeRow.id) notFound();

  const [categories, units, policies] = await Promise.all([
    listCategories(db),
    listUnits(db),
    listCancellationPolicies(db),
  ]);
  const subcategoryLists = await Promise.all(categories.map((cat) => listSubcategories(db, cat.id)));
  const subcategories = subcategoryLists.flat();

  return (
    <div className="flex flex-col gap-6">
      <h1 className="text-2xl font-semibold">Edit Item — {itemState.name}</h1>
      <ItemWizard
        storeId={storeRow.id}
        storeIsActive={storeRow.isActive}
        taxonomy={{ categories, subcategories, units, policies }}
        initial={{
          id: itemState.id,
          name: itemState.name,
          isPublished: itemState.isPublished,
          images: itemState.images,
          rentalPriceTiers: itemState.rentalPriceTiers.map((tier) => ({
            id: tier.id,
            minDurationHours: tier.minDurationHours,
            maxDurationHours: tier.maxDurationHours,
            pricePerUnit: tier.pricePerUnit.toString(),
          })),
        }}
      />
      <BlockSlotForm itemId={itemState.id} quantity={itemState.quantity} />
    </div>
  );
}
