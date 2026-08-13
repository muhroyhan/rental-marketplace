import type { MetadataRoute } from "next";
import { env } from "@/env";

export default function robots(): MetadataRoute.Robots {
  return {
    rules: {
      userAgent: "*",
      allow: "/",
      disallow: ["/cart", "/checkout", "/orders", "/account", "/vendor", "/dev"],
    },
    sitemap: `${env.APP_URL}/sitemap.xml`,
  };
}
