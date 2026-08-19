import type { GuideEntry } from "../types";

export const availabilityEntries: GuideEntry[] = [
  {
    id: "availability.gist-exclusion",
    routeGroups: ["public", "renter"],
    pages: ["/items"],
    anchor: "item.availability-picker",
    title: "Bagaimana RentHub memastikan satu unit tidak disewa dua orang di waktu yang sama?",
    shortCaption:
      "Ketersediaan tidak cuma dicek di aplikasi — database sendiri yang menolak dua booking bertabrakan untuk unit fisik yang sama, bahkan kalau dua permintaan datang di detik yang sama persis.",
    technicalDetail:
      "Tabel reservation punya constraint EXCLUDE USING GIST (item_id WITH =, slot_index WITH =, period WITH &&) yang hanya berlaku untuk state 'hold', 'confirmed', dan 'blocked'. Artinya Postgres sendiri yang menjamin tidak ada dua reservasi aktif yang periodenya tumpang tindih pada slot fisik yang sama — bukan sekadar dicek di level aplikasi lalu berharap tidak ada yang menyelinap. Desain ini hasil koreksi: versi awal hanya mengunci (item_id, period), yang diam-diam membatasi SETIAP barang jadi kuantitas 1 berapa pun unit yang dimiliki vendor. Menambahkan slot_index (0 sampai quantity-1) membuat jaminannya jadi 'satu reservasi aktif per unit fisik per saat', sehingga satu baris keranjang qty 3 menyisipkan 3 baris ke 3 slot berbeda. State 'blocked' ikut dalam predikat yang sama, jadi jadwal perawatan atau kerusakan dijaga mekanisme yang sama persis. Pertahanannya dua lapis: computeFreeSlots/getAvailableQty di aplikasi untuk penolakan cepat dengan pesan yang enak dibaca, dan constraint DB sebagai jaminan sesungguhnya — kalau tetap bertabrakan, Postgres melempar 23P01 dan itu diterjemahkan jadi ConflictError, tidak pernah di-retry, karena periodenya memang sudah benar-benar diambil orang lain.",
    citations: [
      {
        path: "src/db/migrations/0001_availability_and_ledger_constraints.sql",
        lines: "38-43",
        note: "constraint EXCLUDE USING GIST-nya sendiri",
      },
      {
        path: "src/db/schema/availability.ts",
        lines: "43-54",
        note: "kenapa modelnya per-slot-unit-fisik, bukan per baris keranjang",
      },
      {
        path: "src/modules/availability/policy.ts",
        lines: "154-175",
        note: "23P01 -> ConflictError, tidak pernah di-retry",
      },
    ],
    relatedArchPage: "/how-it-works#availability.gist-exclusion",
    tags: ["availability", "database", "concurrency", "standout"],
  },
];
