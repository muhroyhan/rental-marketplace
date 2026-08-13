import type { Metadata } from "next";
import { db } from "@/db/client";
import { requireRole } from "@/lib/session";
import { listUnits } from "@/modules/catalog/queries";
import { UnitManager } from "./unit-manager";

export const metadata: Metadata = {
  title: "Satuan — Admin RentHub",
  robots: { index: false, follow: false },
};

export default async function AdminUnitsPage() {
  await requireRole("admin");
  const units = await listUnits(db);

  return (
    <div className="flex flex-col gap-6">
      <div>
        <h1 className="text-2xl font-semibold">Satuan Sewa</h1>
        <p className="text-sm text-muted-foreground">Dipakai vendor saat membuat item (wizard langkah 1) — tidak ada CRUD-nya sebelum ini.</p>
      </div>
      <UnitManager units={units} />
    </div>
  );
}
