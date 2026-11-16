import type { Metadata } from "next";
import { brandObject } from "@multica/core/i18n/branding";
import { pageMetadata } from "@/features/landing/utils/page-metadata";
import { AboutPageClient } from "@/features/landing/components/about-page-client";
import { PRODUCT_NAME } from "@/config/product-brand";

export async function generateMetadata(): Promise<Metadata> {
  return brandObject(await pageMetadata("about", "/about"), PRODUCT_NAME);
}

export default function AboutPage() {
  return <AboutPageClient />;
}
