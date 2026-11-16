import type { Metadata } from "next";
import { brandObject } from "@multica/core/i18n/branding";
import { pageMetadata } from "@/features/landing/utils/page-metadata";
import { ContactSalesPageClient } from "@/features/landing/components/contact-sales-page-client";
import { PRODUCT_NAME } from "@/config/product-brand";

export async function generateMetadata(): Promise<Metadata> {
  return brandObject(await pageMetadata("contactSales", "/contact-sales"), PRODUCT_NAME);
}

export default function ContactSalesPage() {
  return <ContactSalesPageClient />;
}
