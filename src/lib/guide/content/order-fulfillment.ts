import type { GuideEntry } from "../types";

export const orderFulfillmentEntries: GuideEntry[] = [
  {
    id: "order.status-aggregation",
    routeGroups: ["admin"],
    pages: ["/admin/orders"],
    anchor: "order.status-badge",
    relatedArchPage: "/how-it-works#order.status-aggregation",
    title: "Kenapa satu 'order' bisa menunjukkan status yang bukan status baris manapun secara harfiah?",
    shortCaption:
      "Order tidak punya kolom status sendiri — badge ini dihitung ulang dari semua baris di dalamnya setiap kali dilihat, bukan dibaca dari database.",
    technicalDetail:
      "Tabel order tidak punya kolom status sama sekali; status hidup di order_line, karena satu order bisa mencakup beberapa toko yang masing-masing selesai di jadwalnya sendiri. deriveOrderStatus menghitung status gabungan dengan aturan 'yang paling belum selesai menang' (AGGREGATE_PRIORITY, dari disputed sampai completed) — baris cancelled/declined diabaikan dari perhitungan ini KECUALI semua baris berstatus itu, baru order-nya sendiri dibaca cancelled/declined. Satu kasus sengaja diputuskan secara spesifik: campuran cancelled DAN declined tanpa baris aktif dibaca sebagai cancelled, bukan declined — karena renter yang membaca daftar order-nya sendiri punya alasan lebih besar untuk melihat 'kamu yang batalkan' daripada 'vendor yang tolak' ketika keduanya terjadi di baris berbeda pada order yang sama.",
    citations: [
      {
        path: "src/modules/order/policy.ts",
        lines: "53-101",
        note: "AGGREGATE_PRIORITY + deriveOrderStatus, termasuk aturan campuran cancelled/declined",
      },
    ],
    tags: ["order", "vendor", "admin"],
  },
  {
    id: "order.vendor-confirmed-forfeiture",
    routeGroups: ["vendor"],
    pages: ["/vendor/orders"],
    anchor: "order.confirm-button",
    relatedArchPage: "/how-it-works#order.vendor-confirmed-forfeiture",
    title: "Kenapa menekan tombol ini mengubah aturan pembatalan renter?",
    shortCaption:
      "Begitu Anda mengonfirmasi, renter yang membatalkan sesudahnya kehilangan biaya layanan 5% — sebelum konfirmasi, pembatalan renter selalu refund penuh.",
    technicalDetail:
      "hasVendorConfirmed membaca status SAAT INI untuk menentukan apakah renterCancel harus menerapkan aturan forfeiture 5% (plan §7.1). Ini bekas perbaikan bug nyata: pengecekan awalnya 'status !== awaitingConfirmation', yang benar untuk status itu sendiri tapi salah untuk awaitingPayment dan pendingVerification — keduanya juga 'tidak sama dengan awaitingConfirmation', sehingga renter kehilangan biaya layanan untuk pesanan yang bahkan belum pernah dilihat vendornya. hasVendorConfirmed sekarang membalik logikanya: mendaftar status-status SEBELUM konfirmasi secara eksplisit (PRE_VENDOR_CONFIRMATION_STATUSES) dan menganggap semua status LAINNYA sebagai sudah dikonfirmasi — termasuk status yang belum ada saat kode ini ditulis.",
    citations: [
      {
        path: "src/modules/order/policy.ts",
        lines: "38-51",
        note: "hasVendorConfirmed + cerita bug PRE_VENDOR_CONFIRMATION_STATUSES",
      },
    ],
    tags: ["order", "vendor", "money"],
  },
  {
    id: "order.two-phase-settlement",
    routeGroups: ["vendor"],
    pages: ["/vendor/orders"],
    anchor: "order.inspect-button",
    relatedArchPage: "/how-it-works#order.two-phase-settlement",
    title: "Kenapa tombol ini tidak langsung menyelesaikan pesanan?",
    shortCaption:
      "Memeriksa barang hanya membuka jendela sengketa 72 jam — uang Anda baru cair otomatis setelah jendela itu tutup tanpa ada klaim.",
    technicalDetail:
      "inspectAndFinish sengaja berhenti di status 'returned', tidak langsung ke 'completed'. Sebelumnya renting -> returned -> completed berjalan dalam satu transaksi yang sama, sehingga status 'returned' tidak pernah benar-benar teramati — padahal dispute cuma boleh dibuka dari status itu (tabel transisi plan §9). Akibatnya renter tidak pernah punya kesempatan mengajukan klaim. Sekarang 'completed' berarti 'sudah settle', bukan 'sudah diperiksa': job settle-completed-orders yang menjalankan returned -> completed setelah jendela 72 jam tertutup tanpa dispute, melepas uang vendor dan deposit renter dalam satu transaksi ledger yang sama. Tidak ada perubahan ledger sama sekali di langkah 'Periksa & selesaikan' ini — vendor_pending tetap diam sampai job itu jalan.",
    citations: [
      {
        path: "src/modules/order/service.ts",
        lines: "1029-1045",
        note: "inspectAndFinish — kenapa berhenti di returned, bukan langsung completed",
      },
      {
        path: "src/modules/order/settlement.ts",
        lines: "23-60",
        note: "doSettleOrderLine — dua penjaga idempotensi yang membuat job ini aman dijalankan tiap jam selamanya",
      },
    ],
    tags: ["order", "vendor", "concurrency", "money"],
  },
];
