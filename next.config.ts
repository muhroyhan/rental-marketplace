import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // Playwright starts an isolated development server alongside a developer's local server.
  // The default remains `.next`; only the E2E process opts into its own lock and cache path.
  distDir: process.env.E2E_NEXT_DIST_DIR ?? ".next",
  // Design audit (Phase 6.5 limitation): the dev-mode indicator overlays the mobile bottom-tab
  // bar's "Beranda" tab in every screenshot, obscuring active-tab review. Off everywhere, not
  // just during capture — it's dev-only chrome, not part of the shipped UI either way.
  devIndicators: false,
  images: {
    // Item/store images are plain pasted URLs (UI plan §2.2 — no object storage in M1),
    // hosted anywhere the vendor chose, so next/image can't be pinned to a known host.
    remotePatterns: [{ protocol: "https", hostname: "**" }],
  },
};

export default nextConfig;
