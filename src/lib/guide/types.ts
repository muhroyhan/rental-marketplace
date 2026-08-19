export type RouteGroup = "public" | "renter" | "vendor" | "admin";

/**
 * A pointer to real source, never a copy of it — the guide quotes business logic by
 * path+line, it never re-implements or paraphrases it into runnable code.
 */
export interface GuideCitation {
  /** Repo-relative path, e.g. "src/modules/cart/service.ts". Label only — never fetched or parsed at runtime. */
  path: string;
  /** e.g. "227-390" or "282". */
  lines?: string;
  /** Optional one-line note on what's at that citation. */
  note?: string;
}

export interface GuideEntry {
  /** Stable id, e.g. "cart.advisory-lock". Never renumbered or reused once shipped. */
  id: string;
  routeGroups: RouteGroup[];
  /** Path prefixes this entry is relevant on, e.g. ["/cart"]. Used by the G3 "behind the scenes" panel. */
  pages?: string[];
  /** Key a page opts into via <GuideAnchor id="..."> to attach this entry to a specific spot in its UI. */
  anchor?: string;
  title: string;
  /** Always visible, plain-language, 1-2 kalimat. */
  shortCaption: string;
  /** Behind "Lihat detail teknis". */
  technicalDetail: string;
  citations: GuideCitation[];
  /** Deep link into the architecture page, e.g. "/how-it-works#gist-exclusion" (wired starting G4). */
  relatedArchPage?: string;
  tags?: string[];
}
