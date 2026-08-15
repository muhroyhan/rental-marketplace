import Link from "next/link";

export type FilterPillOption = { value: string; label: string };

/**
 * State-filter pills for admin list pages (disputes, withdrawals) — was duplicated verbatim
 * in both files before this extraction (Phase 7 admin table/filter-bar pattern). Plain
 * `<Link>`s, not a client component: the active state is server-driven from `searchParams`,
 * so no client state or `"use client"` boundary is needed here.
 */
export function FilterPillNav({
  basePath,
  paramName,
  options,
  active,
}: {
  basePath: string;
  paramName: string;
  options: readonly FilterPillOption[];
  active: string;
}) {
  return (
    <nav className="flex flex-wrap gap-2 text-sm">
      {options.map((option) => (
        <Link
          key={option.value}
          href={`${basePath}?${paramName}=${option.value}`}
          aria-current={option.value === active ? "page" : undefined}
          className={
            option.value === active
              ? "rounded-full bg-primary px-3 py-1.5 font-medium text-primary-foreground"
              : "rounded-full border border-border px-3 py-1.5 hover:bg-muted"
          }
        >
          {option.label}
        </Link>
      ))}
    </nav>
  );
}
