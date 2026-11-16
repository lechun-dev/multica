import type { Metadata } from "next";
import { brandObject } from "@multica/core/i18n/branding";
import { pageMetadata } from "@/features/landing/utils/page-metadata";
import { fetchLatestRelease } from "@/features/landing/utils/github-release";
import { getRequestPlatform } from "@/features/landing/utils/request-platform";
import { isDownloadKey } from "@/features/landing/utils/download-target";
import { DownloadClient } from "./download-client";
import { PRODUCT_NAME } from "@/config/product-brand";

export async function generateMetadata(): Promise<Metadata> {
  return brandObject(await pageMetadata("download", "/download"), PRODUCT_NAME);
}

// The page renders per request so its first paint names the visitor's
// platform. The release itself comes from the fetch cache, refreshed at
// most every 5 minutes (see fetchLatestRelease).
export default async function DownloadPage({
  searchParams,
}: {
  searchParams: Promise<{ started?: string | string[] }>;
}) {
  const [release, platform, params] = await Promise.all([fetchLatestRelease(), getRequestPlatform(), searchParams]);
  const started = isDownloadKey(params.started) ? params.started : null;
  return <DownloadClient release={release} platform={platform} started={started} />;
}
