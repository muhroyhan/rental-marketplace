import type { GuideEntry } from "../types";

export const pricingEntries: GuideEntry[] = [
  {
    id: "pricing.line-computation",
    routeGroups: ["renter"],
    pages: ["/cart"],
    anchor: "cart.totals",
    title: "Dari mana angka-angka rincian ini dihitung?",
    shortCaption:
      "Semua baris di rincian ini — subtotal sewa, biaya layanan 5%, deposit, ongkir — keluar dari satu fungsi hitung yang sama; tampilan ini hanya menampilkannya, tidak pernah menghitung ulang sendiri.",
    technicalDetail:
      "computeLinePricing adalah satu fungsi murni yang memuat seluruh rumus harga. Tier harga dipilih dari durasi sewa, lalu subtotal sewa = harga per unit tagihan x jumlah unit tagihan x kuantitas. Biaya layanan renter 5% dihitung dari subtotal sewa itu, deposit dikali kuantitas, dan total yang dibayar renter = subtotal sewa + biaya layanan + ongkir + deposit + pajak - diskon. Sisi vendor dihitung di fungsi yang sama: tarif komisi vendor tergantung apakah sewa termasuk operator — 3% bila termasuk operator, 10% bila tidak — dan pendapatan platform = biaya layanan renter + komisi vendor - bagian diskon yang ditanggung platform. Karena semuanya satu fungsi murni tanpa efek samping, angka di keranjang, di checkout, dan yang nanti dibekukan ke pesanan dijamin berasal dari sumber yang sama. Komponen PriceBreakdownCard yang menampilkan rincian ini sengaja tidak boleh menghitung apa pun; komentarnya sendiri menyebut bahwa UI tidak boleh melenceng dari apa yang dicatat ledger.",
    citations: [
      { path: "src/modules/pricing/policy.ts", lines: "94-139", note: "computeLinePricing, seluruh rumusnya" },
      { path: "src/modules/pricing/policy.ts", lines: "6-10", note: "FEE_RATES: renter 5%, vendor 3% / 10%" },
      {
        path: "src/components/renthub/price-breakdown-card.tsx",
        lines: "6-10",
        note: "UI hanya merender rincian yang sudah dihitung",
      },
    ],
    relatedArchPage: "/how-it-works#pricing.line-computation",
    tags: ["pricing", "money"],
  },
  {
    id: "money.largest-remainder",
    routeGroups: ["renter"],
    pages: ["/checkout"],
    anchor: "checkout.delivery",
    title: "Ke mana perginya sisa pembulatan saat satu biaya dibagi ke beberapa item?",
    shortCaption:
      "Satu ongkir yang dibagi ke beberapa item selalu dijumlahkan kembali persis ke angka aslinya — sisa pembulatannya dibagikan, bukan dibuang.",
    technicalDetail:
      "Semua pembagian uang di aplikasi ini lewat satu fungsi: allocateLargestRemainder. Rp 100.000 dibagi 3 menghasilkan 33.334 + 33.333 + 33.333, bukan 33.333 tiga kali yang totalnya cuma 99.999. Fungsi ini dipakai bersama oleh pembagian ongkir per baris keranjang, pembagian diskon promo tingkat-keranjang ke tiap baris pesanan saat checkout, kaki-kaki ledger saat pembayaran ditangkap, dan pembalikan saat refund — sebelumnya ada tiga salinan ad-hoc dari logika ini, dan tiap salinan diam-diam kehilangan rupiah. Ada satu penjaga yang menarik di dalamnya: bobot negatif ditolak keras, bukan dihitung. Dengan bobot [250000, -25000] totalnya masih positif sehingga jalur proporsional berjalan normal dan peserta pertama menerima 111% dari uangnya — persis itulah yang pernah membuat satu checkout kelebihan mengkredit vendor Rp 20.000 dan akun pendapatan platform Rp 3.334, sementara trigger jumlah-nol di ledger tetap merasa semuanya seimbang. Seimbang bukan berarti benar.",
    citations: [
      { path: "src/lib/money.ts", lines: "49-119", note: "allocateLargestRemainder" },
      { path: "src/lib/money.ts", lines: "54-72", note: "penjaga bobot negatif + bug historis yang memicunya" },
      { path: "src/lib/money.ts", lines: "121-127", note: "splitRupiah hanya pembungkus dengan bobot sama" },
    ],
    relatedArchPage: "/how-it-works#money.largest-remainder",
    tags: ["money", "checkout"],
  },
];
