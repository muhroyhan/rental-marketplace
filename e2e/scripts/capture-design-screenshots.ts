import { mkdir, readFile } from "node:fs/promises";
import path from "node:path";
import { chromium } from "@playwright/test";

type Viewport = "desktop" | "mobile";

const VIEWPORTS: Record<Viewport, { width: number; height: number }> = {
  desktop: { width: 1440, height: 900 },
  mobile: { width: 390, height: 844 },
};

type PersonaName =
  | "renterReady"
  | "renterAddressless"
  | "renterDebtor"
  | "vendorOwner"
  | "vendorNoStore"
  | "admin"
  | "bannedUser";

/**
 * `resolvePath` receives the shared `Fixtures` instance (lazily constructed only if a phase
 * actually needs it) plus the persona manifest, so routes that require seed data (e.g. an item
 * slug, or a cart line so the tab-bar badge has something to show) can create their own fixture
 * and return the resulting path. Routes that don't need seed data ignore the argument.
 */
type RouteContext = {
  fixtures: FixturesModule;
  personaUserId: (name: PersonaName) => string;
};

type RouteSpec = {
  label: string;
  persona?: PersonaName;
  viewports: Viewport[];
  resolvePath: (context: RouteContext) => Promise<string> | string;
};

type PhaseConfig = {
  phase: number;
  routes: RouteSpec[];
};

// Only imported (and DB-connected) lazily, after E2E env vars are configured — see `main()`.
type FixturesModule = import("../../src/db/testing/fixtures").Fixtures;

const PHASES: PhaseConfig[] = [
  {
    phase: 1,
    routes: [
      { label: "home", viewports: ["desktop", "mobile"], resolvePath: () => "/" },
      {
        label: "item-detail",
        viewports: ["desktop", "mobile"],
        resolvePath: async ({ fixtures }) => {
          const itemId = await fixtures.createItem({
            name: "Design Review Camera",
            categoryName: "Design Review",
            rentalPriceTier: { minDurationHours: 24, pricePerUnit: 100_000n },
          });
          const routeData = await fixtures.getItemRouteData(itemId);
          return `/items/${routeData.itemSlug}`;
        },
      },
      { label: "sign-in", viewports: ["desktop"], resolvePath: () => "/sign-in" },
      { label: "admin-kyc", persona: "admin", viewports: ["desktop"], resolvePath: () => "/admin/kyc" },
    ],
  },
  {
    phase: 2,
    routes: [
      { label: "home", viewports: ["desktop", "mobile"], resolvePath: () => "/" },
      {
        // Seeds one cart line first: an empty cart renders the empty state, which would show
        // neither the tab-bar cart badge nor the page-shell's bottom padding under real content.
        label: "cart",
        persona: "renterReady",
        viewports: ["desktop", "mobile"],
        resolvePath: async ({ fixtures, personaUserId }) => {
          const itemId = await fixtures.createItem({
            name: "Design Review Tripod",
            categoryName: "Design Review",
            rentalPriceTier: { minDurationHours: 24, pricePerUnit: 75_000n },
          });
          const start = new Date(Date.now() + 24 * 60 * 60 * 1000);
          const end = new Date(start.getTime() + 24 * 60 * 60 * 1000);
          await fixtures.addSelfPickupCartLineForUser({
            renterId: personaUserId("renterReady"),
            itemId,
            period: { start, end },
          });
          return "/cart";
        },
      },
      {
        label: "vendor-dashboard",
        persona: "vendorOwner",
        viewports: ["desktop", "mobile"],
        resolvePath: () => "/vendor/dashboard",
      },
      {
        label: "admin-dashboard",
        persona: "admin",
        viewports: ["desktop", "mobile"],
        resolvePath: () => "/admin/dashboard",
      },
      { label: "sign-in", viewports: ["desktop", "mobile"], resolvePath: () => "/sign-in" },
    ],
  },
  {
    phase: 3,
    routes: [
      { label: "home", viewports: ["desktop", "mobile"], resolvePath: () => "/" },
      {
        label: "search",
        viewports: ["desktop", "mobile"],
        resolvePath: async ({ fixtures }) => {
          await fixtures.createItem({
            name: "Design Review Kamera",
            rentalPriceTier: { minDurationHours: 24, pricePerUnit: 100_000n },
          });
          return "/search?q=Design+Review+Kamera";
        },
      },
      {
        label: "category",
        viewports: ["desktop", "mobile"],
        resolvePath: async ({ fixtures }) => {
          const itemId = await fixtures.createItem({
            name: "Design Review Category Camera",
            categoryName: "Design Review Category",
            rentalPriceTier: { minDurationHours: 24, pricePerUnit: 100_000n },
          });
          const routeData = await fixtures.getItemRouteData(itemId);
          return `/categories/${routeData.categorySlug}`;
        },
      },
      {
        label: "store",
        viewports: ["desktop", "mobile"],
        resolvePath: async ({ fixtures }) => {
          const itemId = await fixtures.createItem({
            name: "Design Review Store Camera",
            storeName: "Design Review Store",
            rentalPriceTier: { minDurationHours: 24, pricePerUnit: 100_000n },
          });
          const routeData = await fixtures.getItemRouteData(itemId);
          return `/stores/${routeData.storeSlug}`;
        },
      },
      {
        label: "item-detail",
        viewports: ["desktop", "mobile"],
        resolvePath: async ({ fixtures }) => {
          const itemId = await fixtures.createItem({
            name: "Design Review Detail Camera",
            description: "Kamera mirrorless untuk review desain — deskripsi contoh.",
            rentalPriceTiers: [
              { minDurationHours: 1, maxDurationHours: 24, billingUnitHours: 1, pricePerUnit: 15_000n },
              { minDurationHours: 24, pricePerUnit: 100_000n },
            ],
            cancellationPolicyTiers: [
              { minHoursBeforeStart: 48, refundPercent: 90 },
              { minHoursBeforeStart: 12, refundPercent: 50 },
            ],
            imageUrls: [
              "https://placehold.co/600x600/png?text=RentHub+1",
              "https://placehold.co/600x600/png?text=RentHub+2",
              "https://placehold.co/600x600/png?text=RentHub+3",
            ],
          });
          const routeData = await fixtures.getItemRouteData(itemId);
          return `/items/${routeData.itemSlug}`;
        },
      },
    ],
  },
  {
    phase: 4,
    routes: [
      { label: "sign-in", viewports: ["desktop", "mobile"], resolvePath: () => "/sign-in" },
      { label: "sign-up", viewports: ["desktop", "mobile"], resolvePath: () => "/sign-up" },
    ],
  },
  {
    phase: 5,
    routes: [
      {
        // Same seeding pattern as Phase 2's cart route: one self-pickup line so the price
        // breakdown, promo box, and sticky CTA all render against real content instead of the
        // empty-cart branch.
        label: "cart",
        persona: "renterReady",
        viewports: ["desktop", "mobile"],
        resolvePath: async ({ fixtures, personaUserId }) => {
          const itemId = await fixtures.createItem({
            name: "Design Review Lensa",
            categoryName: "Design Review",
            rentalPriceTier: { minDurationHours: 24, pricePerUnit: 120_000n },
          });
          const start = new Date(Date.now() + 24 * 60 * 60 * 1000);
          const end = new Date(start.getTime() + 24 * 60 * 60 * 1000);
          await fixtures.addSelfPickupCartLineForUser({
            renterId: personaUserId("renterReady"),
            itemId,
            period: { start, end },
          });
          return "/cart";
        },
      },
      {
        label: "checkout",
        persona: "renterReady",
        viewports: ["desktop", "mobile"],
        resolvePath: async ({ fixtures, personaUserId }) => {
          const itemId = await fixtures.createItem({
            name: "Design Review Tripod Checkout",
            categoryName: "Design Review",
            rentalPriceTier: { minDurationHours: 24, pricePerUnit: 90_000n },
          });
          const start = new Date(Date.now() + 24 * 60 * 60 * 1000);
          const end = new Date(start.getTime() + 24 * 60 * 60 * 1000);
          await fixtures.addSelfPickupCartLineForUser({
            renterId: personaUserId("renterReady"),
            itemId,
            period: { start, end },
          });
          return "/checkout";
        },
      },
      // `/checkout/[orderId]/payment` and `/orders/[orderId]` need a real order + payment
      // intent id, which has no `Fixtures` helper (only cart-level fixtures exist) — building
      // one would mean writing against `order`/`payment` modules directly from this script,
      // which is out of scope here. Skipped per the plan's explicit fallback for this exact
      // gap (§Phase 5 Visual Review note); documented as a limitation in the phase summary.
      { label: "orders", persona: "renterReady", viewports: ["desktop", "mobile"], resolvePath: () => "/orders" },
      { label: "account", persona: "renterReady", viewports: ["desktop"], resolvePath: () => "/account" },
      {
        label: "account-addresses",
        persona: "renterReady",
        viewports: ["desktop"],
        resolvePath: () => "/account/addresses",
      },
      {
        label: "account-verify-identity",
        persona: "renterReady",
        viewports: ["desktop"],
        resolvePath: () => "/account/verify-identity",
      },
    ],
  },
  {
    phase: 6,
    routes: [
      { label: "vendor-dashboard", persona: "vendorOwner", viewports: ["desktop", "mobile"], resolvePath: () => "/vendor/dashboard" },
      {
        label: "vendor-items",
        persona: "vendorOwner",
        viewports: ["desktop", "mobile"],
        resolvePath: async ({ fixtures, personaUserId }) => {
          const { storeId } = await fixtures.getStoreRouteData(personaUserId("vendorOwner"));
          await fixtures.createItemInStore(storeId, {
            name: "Design Review Vendor Camera",
            rentalPriceTier: { minDurationHours: 24, pricePerUnit: 100_000n },
          });
          return "/vendor/items";
        },
      },
      { label: "vendor-orders", persona: "vendorOwner", viewports: ["desktop", "mobile"], resolvePath: () => "/vendor/orders" },
      {
        label: "vendor-promos",
        persona: "vendorOwner",
        viewports: ["desktop"],
        resolvePath: async ({ fixtures, personaUserId }) => {
          const { storeId } = await fixtures.getStoreRouteData(personaUserId("vendorOwner"));
          await fixtures.createPromoCode({ scope: "store", storeIds: [storeId], code: "DESIGNREVIEW" });
          return "/vendor/promos";
        },
      },
      { label: "vendor-withdrawals", persona: "vendorOwner", viewports: ["desktop"], resolvePath: () => "/vendor/withdrawals" },
    ],
  },
  {
    phase: 7,
    routes: [
      { label: "admin-dashboard", persona: "admin", viewports: ["desktop"], resolvePath: () => "/admin/dashboard" },
      {
        // Representative table pattern (task 1) — one pending KYC request so the queue
        // renders real content instead of the empty state.
        label: "admin-kyc",
        persona: "admin",
        viewports: ["desktop", "mobile"],
        resolvePath: async ({ fixtures }) => {
          const applicantId = await fixtures.createUser();
          await fixtures.submitKycFor(applicantId, {
            type: "ktp",
            number: "3171000000000001",
            fullName: "Design Review Applicant",
            documentUrl: "https://placehold.co/600x400/png?text=KTP",
          });
          return "/admin/kyc";
        },
      },
      {
        // Representative form pattern (task 2) — one category so the list renders alongside
        // the create forms.
        label: "admin-categories",
        persona: "admin",
        viewports: ["desktop"],
        resolvePath: async ({ fixtures }) => {
          await fixtures.createTaxonomy();
          return "/admin/categories";
        },
      },
      { label: "admin-disputes", persona: "admin", viewports: ["desktop"], resolvePath: () => "/admin/disputes" },
      { label: "admin-orders", persona: "admin", viewports: ["desktop", "mobile"], resolvePath: () => "/admin/orders" },
      // Non-admin routes included specifically to prove the Phase 6.5 global quick-win fixes
      // (task 0/0b: font, price hierarchy, sticky-CTA total, padding bug) work app-wide, not
      // just on admin surfaces.
      { label: "home", viewports: ["desktop", "mobile"], resolvePath: () => "/" },
      {
        label: "item-detail",
        viewports: ["mobile"],
        resolvePath: async ({ fixtures }) => {
          const itemId = await fixtures.createItem({
            name: "Design Review Phase 7 Camera",
            categoryName: "Design Review Phase 7",
            rentalPriceTier: { minDurationHours: 24, pricePerUnit: 150_000n },
          });
          const routeData = await fixtures.getItemRouteData(itemId);
          return `/items/${routeData.itemSlug}`;
        },
      },
      {
        label: "cart",
        persona: "renterReady",
        viewports: ["mobile"],
        resolvePath: async ({ fixtures, personaUserId }) => {
          const itemId = await fixtures.createItem({
            name: "Design Review Phase 7 Cart Item",
            categoryName: "Design Review Phase 7",
            rentalPriceTier: { minDurationHours: 24, pricePerUnit: 130_000n },
          });
          const start = new Date(Date.now() + 24 * 60 * 60 * 1000);
          const end = new Date(start.getTime() + 24 * 60 * 60 * 1000);
          await fixtures.addSelfPickupCartLineForUser({
            renterId: personaUserId("renterReady"),
            itemId,
            period: { start, end },
          });
          return "/cart";
        },
      },
    ],
  },
  {
    // Full sweep — union of every unique route across Phase 1-7's tables (~20 routes), used
    // once for Phase 8's before/after: "before" is a snapshot of Phase 1-7's combined end
    // state, "after" is post spot-fix. Not a new set of routes, just the union already
    // exercised individually by earlier phases.
    phase: 8,
    routes: [
      { label: "home", viewports: ["desktop", "mobile"], resolvePath: () => "/" },
      {
        label: "item-detail",
        viewports: ["desktop", "mobile"],
        resolvePath: async ({ fixtures }) => {
          const itemId = await fixtures.createItem({
            name: "Design Review Phase 8 Camera",
            description: "Kamera mirrorless untuk review desain — deskripsi contoh.",
            categoryName: "Design Review Phase 8",
            rentalPriceTiers: [
              { minDurationHours: 1, maxDurationHours: 24, billingUnitHours: 1, pricePerUnit: 15_000n },
              { minDurationHours: 24, pricePerUnit: 150_000n },
            ],
            imageUrls: [
              "https://placehold.co/600x600/png?text=RentHub+1",
              "https://placehold.co/600x600/png?text=RentHub+2",
            ],
          });
          const routeData = await fixtures.getItemRouteData(itemId);
          return `/items/${routeData.itemSlug}`;
        },
      },
      { label: "sign-in", viewports: ["desktop", "mobile"], resolvePath: () => "/sign-in" },
      { label: "sign-up", viewports: ["desktop", "mobile"], resolvePath: () => "/sign-up" },
      {
        label: "search",
        viewports: ["desktop", "mobile"],
        resolvePath: async ({ fixtures }) => {
          await fixtures.createItem({
            name: "Design Review Phase 8 Kamera",
            rentalPriceTier: { minDurationHours: 24, pricePerUnit: 100_000n },
          });
          return "/search?q=Design+Review+Phase+8+Kamera";
        },
      },
      {
        label: "category",
        viewports: ["desktop", "mobile"],
        resolvePath: async ({ fixtures }) => {
          const itemId = await fixtures.createItem({
            name: "Design Review Phase 8 Category Camera",
            categoryName: "Design Review Phase 8 Category",
            rentalPriceTier: { minDurationHours: 24, pricePerUnit: 100_000n },
          });
          const routeData = await fixtures.getItemRouteData(itemId);
          return `/categories/${routeData.categorySlug}`;
        },
      },
      {
        label: "store",
        viewports: ["desktop", "mobile"],
        resolvePath: async ({ fixtures }) => {
          const itemId = await fixtures.createItem({
            name: "Design Review Phase 8 Store Camera",
            storeName: "Design Review Phase 8 Store",
            rentalPriceTier: { minDurationHours: 24, pricePerUnit: 100_000n },
          });
          const routeData = await fixtures.getItemRouteData(itemId);
          return `/stores/${routeData.storeSlug}`;
        },
      },
      {
        label: "cart",
        persona: "renterReady",
        viewports: ["desktop", "mobile"],
        resolvePath: async ({ fixtures, personaUserId }) => {
          const itemId = await fixtures.createItem({
            name: "Design Review Phase 8 Cart Item",
            categoryName: "Design Review Phase 8",
            rentalPriceTier: { minDurationHours: 24, pricePerUnit: 90_000n },
          });
          const start = new Date(Date.now() + 24 * 60 * 60 * 1000);
          const end = new Date(start.getTime() + 24 * 60 * 60 * 1000);
          await fixtures.addSelfPickupCartLineForUser({
            renterId: personaUserId("renterReady"),
            itemId,
            period: { start, end },
          });
          return "/cart";
        },
      },
      {
        label: "checkout",
        persona: "renterReady",
        viewports: ["desktop", "mobile"],
        resolvePath: async ({ fixtures, personaUserId }) => {
          const itemId = await fixtures.createItem({
            name: "Design Review Phase 8 Checkout Item",
            categoryName: "Design Review Phase 8",
            rentalPriceTier: { minDurationHours: 24, pricePerUnit: 95_000n },
          });
          const start = new Date(Date.now() + 24 * 60 * 60 * 1000);
          const end = new Date(start.getTime() + 24 * 60 * 60 * 1000);
          await fixtures.addSelfPickupCartLineForUser({
            renterId: personaUserId("renterReady"),
            itemId,
            period: { start, end },
          });
          return "/checkout";
        },
      },
      { label: "orders", persona: "renterReady", viewports: ["desktop", "mobile"], resolvePath: () => "/orders" },
      { label: "account", persona: "renterReady", viewports: ["desktop"], resolvePath: () => "/account" },
      {
        label: "account-addresses",
        persona: "renterReady",
        viewports: ["desktop"],
        resolvePath: () => "/account/addresses",
      },
      {
        label: "account-verify-identity",
        persona: "renterReady",
        viewports: ["desktop"],
        resolvePath: () => "/account/verify-identity",
      },
      {
        label: "vendor-dashboard",
        persona: "vendorOwner",
        viewports: ["desktop", "mobile"],
        resolvePath: () => "/vendor/dashboard",
      },
      {
        label: "vendor-items",
        persona: "vendorOwner",
        viewports: ["desktop", "mobile"],
        resolvePath: async ({ fixtures, personaUserId }) => {
          const { storeId } = await fixtures.getStoreRouteData(personaUserId("vendorOwner"));
          await fixtures.createItemInStore(storeId, {
            name: "Design Review Phase 8 Vendor Camera",
            rentalPriceTier: { minDurationHours: 24, pricePerUnit: 100_000n },
          });
          return "/vendor/items";
        },
      },
      {
        label: "vendor-orders",
        persona: "vendorOwner",
        viewports: ["desktop", "mobile"],
        resolvePath: () => "/vendor/orders",
      },
      {
        label: "vendor-promos",
        persona: "vendorOwner",
        viewports: ["desktop"],
        resolvePath: async ({ fixtures, personaUserId }) => {
          const { storeId } = await fixtures.getStoreRouteData(personaUserId("vendorOwner"));
          await fixtures.createPromoCode({ scope: "store", storeIds: [storeId], code: "DESIGNP8" });
          return "/vendor/promos";
        },
      },
      {
        label: "vendor-withdrawals",
        persona: "vendorOwner",
        viewports: ["desktop"],
        resolvePath: () => "/vendor/withdrawals",
      },
      {
        label: "admin-dashboard",
        persona: "admin",
        viewports: ["desktop", "mobile"],
        resolvePath: () => "/admin/dashboard",
      },
      {
        label: "admin-kyc",
        persona: "admin",
        viewports: ["desktop", "mobile"],
        resolvePath: async ({ fixtures }) => {
          const applicantId = await fixtures.createUser();
          await fixtures.submitKycFor(applicantId, {
            type: "ktp",
            number: "3171000000000002",
            fullName: "Design Review Phase 8 Applicant",
            documentUrl: "https://placehold.co/600x400/png?text=KTP",
          });
          return "/admin/kyc";
        },
      },
      {
        label: "admin-categories",
        persona: "admin",
        viewports: ["desktop"],
        resolvePath: async ({ fixtures }) => {
          await fixtures.createTaxonomy();
          return "/admin/categories";
        },
      },
      { label: "admin-disputes", persona: "admin", viewports: ["desktop"], resolvePath: () => "/admin/disputes" },
      {
        label: "admin-orders",
        persona: "admin",
        viewports: ["desktop", "mobile"],
        resolvePath: () => "/admin/orders",
      },
    ],
  },
  {
    // Phase 9a — Marketplace Parity (presentational/read-only): location picker, store trust
    // layer, home page structure (category icons, promo banner, load-more feed), item card
    // metadata (store badge, "kali disewa"). One completed rental seeded per route so trust
    // stats and rented-count actually render non-zero instead of the "no data" branch.
    phase: 9,
    routes: [
      {
        label: "home",
        viewports: ["desktop", "mobile"],
        resolvePath: async ({ fixtures, personaUserId }) => {
          await fixtures.createPromoCode({ code: "RENTHUB10" });
          const itemId = await fixtures.createItem({
            name: "Design Review Phase 9 Camera",
            categoryName: "Kamera & Fotografi",
            rentalPriceTier: { minDurationHours: 24, pricePerUnit: 120_000n },
          });
          const routeData = await fixtures.getItemRouteData(itemId);
          const start = new Date(Date.now() + 24 * 60 * 60 * 1000);
          const end = new Date(start.getTime() + 24 * 60 * 60 * 1000);
          const seeded = await fixtures.addCartLineForUser({
            renterId: personaUserId("renterReady"),
            itemId,
            period: { start, end },
          });
          const checkout = await fixtures.checkoutCartForUser({
            cartId: seeded.cartId,
            renterId: personaUserId("renterReady"),
          });
          const vendorUserId = await fixtures.getStoreOwnerId(routeData.storeId);
          await fixtures.advanceOrderLine({
            orderId: checkout.orderId,
            paymentIntentId: checkout.paymentIntentId,
            vendorUserId,
            to: "completed",
          });
          return "/";
        },
      },
      {
        label: "search",
        viewports: ["desktop", "mobile"],
        resolvePath: async ({ fixtures, personaUserId }) => {
          const itemId = await fixtures.createItem({
            name: "Design Review Phase 9 Search Camera",
            categoryName: "Kamera & Fotografi",
            rentalPriceTier: { minDurationHours: 24, pricePerUnit: 110_000n },
          });
          const routeData = await fixtures.getItemRouteData(itemId);
          const start = new Date(Date.now() + 24 * 60 * 60 * 1000);
          const end = new Date(start.getTime() + 24 * 60 * 60 * 1000);
          const seeded = await fixtures.addCartLineForUser({
            renterId: personaUserId("renterReady"),
            itemId,
            period: { start, end },
          });
          const checkout = await fixtures.checkoutCartForUser({
            cartId: seeded.cartId,
            renterId: personaUserId("renterReady"),
          });
          const vendorUserId = await fixtures.getStoreOwnerId(routeData.storeId);
          await fixtures.advanceOrderLine({
            orderId: checkout.orderId,
            paymentIntentId: checkout.paymentIntentId,
            vendorUserId,
            to: "completed",
          });
          return "/search?q=Design+Review+Phase+9+Search+Camera";
        },
      },
      {
        label: "store",
        viewports: ["desktop", "mobile"],
        resolvePath: async ({ fixtures, personaUserId }) => {
          const itemId = await fixtures.createItem({
            name: "Design Review Phase 9 Store Camera",
            storeName: "Design Review Phase 9 Store",
            categoryName: "Kamera & Fotografi",
            rentalPriceTier: { minDurationHours: 24, pricePerUnit: 130_000n },
          });
          const routeData = await fixtures.getItemRouteData(itemId);
          const start = new Date(Date.now() + 24 * 60 * 60 * 1000);
          const end = new Date(start.getTime() + 24 * 60 * 60 * 1000);
          const seeded = await fixtures.addCartLineForUser({
            renterId: personaUserId("renterReady"),
            itemId,
            period: { start, end },
          });
          const checkout = await fixtures.checkoutCartForUser({
            cartId: seeded.cartId,
            renterId: personaUserId("renterReady"),
          });
          const vendorUserId = await fixtures.getStoreOwnerId(routeData.storeId);
          await fixtures.advanceOrderLine({
            orderId: checkout.orderId,
            paymentIntentId: checkout.paymentIntentId,
            vendorUserId,
            to: "completed",
          });
          return `/stores/${routeData.storeSlug}`;
        },
      },
      {
        label: "item-detail",
        viewports: ["desktop", "mobile"],
        resolvePath: async ({ fixtures, personaUserId }) => {
          const itemId = await fixtures.createItem({
            name: "Design Review Phase 9 Detail Camera",
            categoryName: "Kamera & Fotografi",
            rentalPriceTier: { minDurationHours: 24, pricePerUnit: 140_000n },
          });
          const routeData = await fixtures.getItemRouteData(itemId);
          const start = new Date(Date.now() + 24 * 60 * 60 * 1000);
          const end = new Date(start.getTime() + 24 * 60 * 60 * 1000);
          const seeded = await fixtures.addCartLineForUser({
            renterId: personaUserId("renterReady"),
            itemId,
            period: { start, end },
          });
          const checkout = await fixtures.checkoutCartForUser({
            cartId: seeded.cartId,
            renterId: personaUserId("renterReady"),
          });
          const vendorUserId = await fixtures.getStoreOwnerId(routeData.storeId);
          await fixtures.advanceOrderLine({
            orderId: checkout.orderId,
            paymentIntentId: checkout.paymentIntentId,
            vendorUserId,
            to: "completed",
          });
          return `/items/${routeData.itemSlug}`;
        },
      },
    ],
  },
  {
    // Phase 9b-1 — Marketplace Parity, cart/checkout grouping (presentational): store header +
    // "Hapus semua" per group + banner nested in-group + per-store subtotal on `/cart`; a
    // 4-section recap (address → items → delivery → payment) on `/checkout`. Two stores with a
    // combined-delivery pair in one of them, so both the grouping AND the nested banner are
    // visible in the same shot.
    phase: 10,
    routes: [
      {
        label: "cart",
        persona: "renterReady",
        viewports: ["desktop", "mobile"],
        resolvePath: async ({ fixtures, personaUserId }) => {
          const start = new Date(Date.now() + 24 * 60 * 60 * 1000);
          const end = new Date(start.getTime() + 24 * 60 * 60 * 1000);

          const storeAItem1 = await fixtures.createItem({
            name: "Design Review Phase 9b Camera A1",
            storeName: "Design Review Phase 9b Store A",
            categoryName: "Kamera & Fotografi",
            rentalPriceTier: { minDurationHours: 24, pricePerUnit: 100_000n },
          });
          const routeDataA = await fixtures.getItemRouteData(storeAItem1);
          const storeAItem2 = await fixtures.createItemInStore(routeDataA.storeId, {
            name: "Design Review Phase 9b Camera A2",
            rentalPriceTier: { minDurationHours: 24, pricePerUnit: 80_000n },
          });
          const storeBItem1 = await fixtures.createItem({
            name: "Design Review Phase 9b Camera B1",
            storeName: "Design Review Phase 9b Store B",
            categoryName: "Kamera & Fotografi",
            rentalPriceTier: { minDurationHours: 24, pricePerUnit: 120_000n },
          });

          const renterId = personaUserId("renterReady");
          await fixtures.addCartLineForUser({ renterId, itemId: storeAItem1, period: { start, end } });
          await fixtures.addCartLineForUser({ renterId, itemId: storeAItem2, period: { start, end } });
          await fixtures.addCartLineForUser({ renterId, itemId: storeBItem1, period: { start, end } });

          return "/cart";
        },
      },
      {
        label: "checkout",
        persona: "renterReady",
        viewports: ["desktop", "mobile"],
        resolvePath: async ({ fixtures, personaUserId }) => {
          const start = new Date(Date.now() + 24 * 60 * 60 * 1000);
          const end = new Date(start.getTime() + 24 * 60 * 60 * 1000);

          const storeAItem = await fixtures.createItem({
            name: "Design Review Phase 9b Checkout Camera A",
            storeName: "Design Review Phase 9b Checkout Store A",
            categoryName: "Kamera & Fotografi",
            rentalPriceTier: { minDurationHours: 24, pricePerUnit: 100_000n },
          });
          const storeBItem = await fixtures.createItem({
            name: "Design Review Phase 9b Checkout Camera B",
            storeName: "Design Review Phase 9b Checkout Store B",
            categoryName: "Kamera & Fotografi",
            rentalPriceTier: { minDurationHours: 24, pricePerUnit: 90_000n },
          });

          const renterId = personaUserId("renterReady");
          await fixtures.addCartLineForUser({ renterId, itemId: storeAItem, period: { start, end } });
          await fixtures.addCartLineForUser({ renterId, itemId: storeBItem, period: { start, end } });

          return "/checkout";
        },
      },
    ],
  },
];

function parseArgs(argv: string[]): { phase: number; stage: "before" | "after" } {
  const args = new Map<string, string>();
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token?.startsWith("--")) {
      const key = token.slice(2);
      const value = argv[i + 1];
      if (value === undefined) throw new Error(`Missing value for --${key}`);
      args.set(key, value);
      i += 1;
    }
  }

  const phaseRaw = args.get("phase");
  const stageRaw = args.get("stage");
  if (!phaseRaw) throw new Error("Usage: capture-design-screenshots.ts --phase <N> --stage <before|after>");
  if (stageRaw !== "before" && stageRaw !== "after") {
    throw new Error('--stage must be "before" or "after"');
  }

  const phase = Number.parseInt(phaseRaw, 10);
  if (Number.isNaN(phase)) throw new Error(`--phase must be a number, got "${phaseRaw}"`);

  return { phase, stage: stageRaw };
}

async function main(): Promise<void> {
  const { phase, stage } = parseArgs(process.argv.slice(2));
  const phaseConfig = PHASES.find((p) => p.phase === phase);
  if (!phaseConfig) {
    throw new Error(`No route table for phase ${phase}. Add one to PHASES in this script.`);
  }

  // Env vars must land before any module that reads `process.env.DATABASE_URL` etc. is
  // imported (`src/env.ts` validates eagerly at import time) — dynamic imports below run
  // after this call, static imports above it do not touch env-dependent modules.
  const { configureE2EEnvironment } = await import("../support/environment");
  const e2e = configureE2EEnvironment();

  // Always loaded, not just when a route sets `.persona`: a route can stay anonymous for
  // browsing (no `.persona`, so the captured session is a signed-out visitor) while its
  // `resolvePath` still calls `personaUserId(...)` to seed fixture data AS an existing
  // persona (Phase 9a's home/search/store/item-detail routes do exactly this — public pages,
  // but the seeded order needs a real renter id). Every phase from 2 onward needed this
  // anyway; the file read is cheap.
  const needsFixtures = true; // route tables may add fixture-backed routes for any phase

  let personaManifest: import("../support/personas").E2EPersonaManifest | undefined;
  {
    const { E2E_PERSONA_MANIFEST_PATH } = await import("../support/personas");
    try {
      personaManifest = JSON.parse(await readFile(E2E_PERSONA_MANIFEST_PATH, "utf8"));
    } catch {
      throw new Error(
        `Could not read persona manifest at ${E2E_PERSONA_MANIFEST_PATH}. Run the e2e suite once first ` +
          `(e.g. "pnpm exec playwright test e2e/journeys.spec.ts") so global-setup creates it, or start the ` +
          `dev server against the e2e database and run global-setup manually.`,
      );
    }
  }

  const { Fixtures } = await import("../../src/db/testing/fixtures");
  const fixtures = needsFixtures ? new Fixtures(`design-review-phase-${phase}-${stage}`) : undefined;

  const outputRoot = path.join(process.cwd(), "docs", "design-review", `phase-${phase}`, stage);
  await mkdir(outputRoot, { recursive: true });

  const browser = await chromium.launch();

  try {
    for (const route of phaseConfig.routes) {
      const storageState = route.persona
        ? personaManifest?.personas[route.persona]?.storageStatePath
        : undefined;
      if (route.persona && !storageState) {
        throw new Error(`Persona "${route.persona}" not found in persona manifest for route "${route.label}".`);
      }

      // Resolved ONCE per route, not per viewport: routes whose `resolvePath` mutates shared
      // state (e.g. adding a cart line to a persona's persistent cart) would otherwise run
      // twice for a desktop+mobile route and leave two duplicate lines behind — caught during
      // Phase 8's full sweep when a "seed one item" cart route rendered two identical lines in
      // the mobile shot.
      const routePath = await route.resolvePath({
        fixtures: fixtures as FixturesModule,
        personaUserId: (name) => {
          const userId = personaManifest?.personas[name]?.userId;
          if (!userId) throw new Error(`Persona "${name}" not found in persona manifest.`);
          return userId;
        },
      });

      for (const viewport of route.viewports) {
        const context = await browser.newContext({
          baseURL: e2e.baseURL,
          storageState,
          viewport: VIEWPORTS[viewport],
          locale: "id-ID",
          timezoneId: "Asia/Jakarta",
        });

        try {
          const page = await context.newPage();
          await page.goto(routePath, { waitUntil: "networkidle" });

          const fileName = `${route.label}--${viewport}.png`;
          const filePath = path.join(outputRoot, fileName);
          await page.screenshot({ path: filePath, fullPage: true });
          console.log(`Captured ${routePath} (${viewport}) -> ${path.relative(process.cwd(), filePath)}`);

          /**
           * A second, viewport-sized shot scrolled to the end of the page — mobile only.
           *
           * `fullPage` cannot answer the question the mobile phases actually care about
           * ("is anything stuck under the fixed bottom bar?"): it pins `position: fixed`
           * elements to the ORIGINAL viewport rather than the expanded capture, so a bottom bar
           * lands partway up a tall image and appears to cover content it does not cover on a
           * real device. This shot is what a phone genuinely shows at the bottom of the scroll.
           */
          if (viewport === "mobile") {
            await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
            await page.waitForTimeout(400);
            const scrolledPath = path.join(outputRoot, `${route.label}--mobile-scrolled.png`);
            await page.screenshot({ path: scrolledPath });
            console.log(`Captured ${routePath} (mobile, scrolled) -> ${path.relative(process.cwd(), scrolledPath)}`);
          }
        } finally {
          await context.close();
        }
      }
    }
  } finally {
    await browser.close();
    if (fixtures) await fixtures.cleanup();
  }
}

main()
  .then(() => {
    // `Fixtures` shares the app's long-lived Drizzle pool (`@/db/client`), which this script has
    // no handle to close. Without an explicit exit the process sits idle after the last
    // screenshot is already on disk, holding the open pool socket.
    process.exit(0);
  })
  .catch((error: unknown) => {
    console.error(error);
    process.exit(1);
  });
