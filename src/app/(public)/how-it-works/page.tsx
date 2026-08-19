import type { Metadata } from "next";
import { env } from "@/env";
import { guideRegistry, guideSections } from "@/lib/guide/content";
import { GuideEntryDetail } from "@/components/guide/guide-callout";
import { Badge } from "@/components/ui/badge";
import type { GuideEntry } from "@/lib/guide/types";

const TITLE = "Cara Kerja RentHub";
const DESCRIPTION =
  "Penjelasan teknis di balik keputusan desain RentHub — availability, keranjang, harga, dan checkout — lengkap dengan kutipan ke kode sumbernya.";

export const metadata: Metadata = {
  title: `${TITLE} — RentHub`,
  description: DESCRIPTION,
  alternates: { canonical: `${env.APP_URL}/how-it-works` },
  openGraph: { title: TITLE, description: DESCRIPTION, url: `${env.APP_URL}/how-it-works`, type: "website" },
};

/** Entries flagged prominent enough to headline the page, ahead of their normal section. */
const standoutEntries: GuideEntry[] = Object.values(guideRegistry).filter((entry) =>
  entry.tags?.includes("standout"),
);

function EntryCard({ entry }: { entry: GuideEntry }) {
  return (
    <section id={entry.id} className="scroll-mt-6 rounded-xl bg-card p-4 ring-1 ring-foreground/10">
      {/* This page IS `entry.relatedArchPage` — showing that link here would point an entry at itself. */}
      <GuideEntryDetail entry={entry} showArchLink={false} />
    </section>
  );
}

/**
 * The `/how-it-works` architecture page (G4) — every guide entry's full explanation in one
 * place, reachable without turning the guide on. `GuideCallout`, `GuideTour`, and the "behind
 * the scenes" panel (G1–G3) all quote the same registry piecemeal, in the context of whatever
 * page a visitor happened to be on; this page is the other direction — read the whole thing,
 * then go find where it applies. `entry.relatedArchPage` is how G1–G3's surfaces link back here.
 */
export default function HowItWorksPage() {
  return (
    <div className="mx-auto flex w-full max-w-3xl flex-col gap-10 px-4 py-8 md:py-10">
      <div className="flex flex-col gap-3">
        <h1 className="font-heading text-2xl font-semibold md:text-3xl">{TITLE}</h1>
        <p className="text-sm text-muted-foreground">
          RentHub ini dibangun ulang dari sebuah manual operasional lama, dengan tujuan eksplisit
          memperbaiki lubang business logic yang ada di sana — bukan cuma memoles tampilannya.
          Halaman ini mengumpulkan semua penjelasan teknis yang biasanya muncul sepotong-sepotong
          lewat toggle &quot;Panduan Portofolio&quot; di halaman keranjang dan checkout, supaya
          bisa dibaca utuh sekaligus. Tiap bagian mengutip file dan baris kode sumber aslinya.
        </p>
      </div>

      {standoutEntries.length > 0 ? (
        <div className="flex flex-col gap-4">
          <h2 className="font-heading text-lg font-medium">Sorotan</h2>
          {standoutEntries.map((entry) => (
            <section
              key={entry.id}
              id={entry.id}
              className="scroll-mt-6 rounded-xl bg-card p-4 ring-2 ring-primary"
            >
              <Badge className="mb-2">Perbaikan terbesar dari manual aslinya</Badge>
              <GuideEntryDetail entry={entry} showArchLink={false} />
            </section>
          ))}
        </div>
      ) : null}

      {guideSections.map((section) => {
        // Standout entries already ran above — a section left with nothing else (currently
        // "Ketersediaan & Booking", whose one entry IS the standout above) renders no empty
        // heading over a gap.
        const entries = section.entries.filter((entry) => !entry.tags?.includes("standout"));
        if (entries.length === 0) return null;

        return (
          <div key={section.title} className="flex flex-col gap-4">
            <h2 className="font-heading text-lg font-medium">{section.title}</h2>
            {entries.map((entry) => (
              <EntryCard key={entry.id} entry={entry} />
            ))}
          </div>
        );
      })}
    </div>
  );
}
