import type { GuideEntry } from "../types";

export const disputeEntries: GuideEntry[] = [
  {
    id: "dispute.two-funding-sources",
    routeGroups: ["admin"],
    pages: ["/admin/disputes"],
    anchor: "dispute.award-inputs",
    relatedArchPage: "/how-it-works#dispute.two-funding-sources",
    title: "Kenapa ganti rugi vendor dan kompensasi renter dua kolom terpisah, bukan satu angka?",
    shortCaption:
      "Dua klaim ini dibayar dari dua sumber uang yang berbeda — deposit renter untuk klaim vendor, uang vendor untuk kompensasi renter — jadi keduanya tidak bisa digabung jadi satu nominal bersih.",
    technicalDetail:
      "computeDepositSplit tidak pernah menghasilkan satu angka bertanda (+/-); ia menghasilkan dua pembayaran independen dari dua sumber dana yang berbeda. Ganti rugi ke vendor dipotong dari deposit yang ditahan dari renter; kompensasi ke renter dipotong dari uang vendor untuk baris pesanan itu (plan §7.2). Setiap nominal yang melebihi sumber dananya sendiri DIPOTONG SECARA DIAM-DIAM secara struktural dan sisanya dicatat sebagai unrecoveredVendorClaim/unrecoveredRenterClaim — benar secara pembukuan, tapi tidak terlihat oleh orang yang menekan tombol: klaim Rp 1.000.000.000 pernah kembali sebagai pembayaran Rp 500.000 tanpa keluhan apa pun. Karena itu previewDepositSplit menjalankan rumus PERSIS yang sama terhadap saldo LIVE yang sama sebelum submit boleh ditekan.",
    citations: [
      {
        path: "src/modules/dispute/service.ts",
        lines: "269-347",
        note: "ResolveDisputeInput + previewDepositSplit — dua sumber dana, klem struktural, kasus Rp 1 miliar jadi Rp 500 ribu",
      },
    ],
    tags: ["dispute", "money"],
  },
  {
    id: "dispute.settles-line-directly",
    routeGroups: ["admin"],
    pages: ["/admin/disputes"],
    anchor: "dispute.resolve-button",
    relatedArchPage: "/how-it-works#dispute.settles-line-directly",
    title: "Kenapa menekan tombol ini langsung menyelesaikan pesanan, bukan mengembalikannya ke antrean?",
    shortCaption:
      "Menyelesaikan dispute sekaligus menutup pesanannya dalam transaksi yang sama — kalau tidak, job penyelesaian rutin akan membayar ulang potongan yang baru saja diputuskan di sini.",
    technicalDetail:
      "doSettleOrderLine (job rutin) menghitung pelepasan uang vendor dari snapshot harga yang DIBEKUKAN saat checkout (lineObligations), bukan dari vendor_pending — terpaksa begitu, karena akun itu di-scope per toko dan tidak bisa dibaca per baris. Itu benar untuk baris yang tidak disengketakan, tapi salah untuk baris yang baru diputuskan: job itu akan melepas angka checkout penuh dan langsung membayarkan kembali potongan yang baru saja diambil resolusi ini. Mengembalikan status ke 'returned' lalu membiarkan job jalan berarti job itu harus tahu soal potongan dispute — jalur tulis kedua yang harus terus disinkronkan dengan yang ini. doResolveDispute karena itu langsung menyelesaikan baris dan menandai settled_at di transaksi yang sama, sehingga penjaga job itu sendiri (settled_at IS NULL) otomatis mengecualikan baris ini.",
    citations: [
      {
        path: "src/modules/dispute/service.ts",
        lines: "349-367",
        note: "doResolveDispute — alasan menyelesaikan baris langsung, bukan mengembalikan ke returned",
      },
      {
        path: "src/modules/order/policy.ts",
        lines: "115-119",
        note: "kenapa disputed -> completed ada di tabel transisi, bukan disputed -> returned",
      },
    ],
    tags: ["dispute", "concurrency", "money"],
  },
];
