import type { Metadata } from "next";
import { brandObject } from "@multica/core/i18n/branding";
import { pageMetadata } from "@/features/landing/utils/page-metadata";
import { ChangelogPageClient } from "@/features/landing/components/changelog-page-client";
import { PRODUCT_NAME } from "@/config/product-brand";

export async function generateMetadata(): Promise<Metadata> {
  return brandObject(await pageMetadata("changelog", "/changelog"), PRODUCT_NAME);
}

export default function ChangelogPage() {
  return <ChangelogPageClient />;
}
