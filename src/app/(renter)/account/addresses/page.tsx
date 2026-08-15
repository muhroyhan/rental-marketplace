import type { Metadata } from "next";
import { db } from "@/db/client";
import { requireSession } from "@/lib/session";
import { listUserAddresses } from "@/modules/identity/queries";
import { AddressManager } from "./address-manager";

export const metadata: Metadata = {
  title: "Alamat Saya — RentHub",
  robots: { index: false, follow: false },
};

export default async function AddressesPage() {
  const session = await requireSession();
  const addresses = await listUserAddresses(db, session.user.id);

  return (
    <div className="flex flex-col gap-6">
      <h1 className="font-heading text-2xl font-semibold">Alamat Saya</h1>
      <AddressManager addresses={addresses} />
    </div>
  );
}
