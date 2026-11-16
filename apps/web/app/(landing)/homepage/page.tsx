import type { Metadata } from "next";
import { brandObject } from "@multica/core/i18n/branding";
import { pageMetadata } from "@/features/landing/utils/page-metadata";
import { MulticaAppEntry } from "@/features/landing/components/multica-app-entry";
import { PRODUCT_NAME } from "@/config/product-brand";

export async function generateMetadata(): Promise<Metadata> {
  return brandObject(await pageMetadata("home", "/homepage"), PRODUCT_NAME);
}

export default function HomepagePage() {
  return <MulticaAppEntry />;
}
