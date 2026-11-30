import { LocaleProvider } from "@/features/landing/i18n";
import { LocaleSuggestion } from "@/features/landing/site/locale-suggestion";
import { jsonLdScript, siteJsonLd } from "@/features/landing/structured-data";
import { getRequestLocale } from "@/lib/request-locale";
import { brandObject } from "@multica/core/i18n/branding";
import { PRODUCT_NAME } from "@/config/product-brand";

export default async function LandingLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  const initialLocale = await getRequestLocale();

  return (
    <>
      <script
        type="application/ld+json"
        dangerouslySetInnerHTML={{
          __html: jsonLdScript(brandObject(siteJsonLd, PRODUCT_NAME)),
        }}
      />
      <div className="landing-light h-full overflow-x-hidden overflow-y-auto bg-white">
        <LocaleProvider initialLocale={initialLocale}>
          <LocaleSuggestion />
          {children}
        </LocaleProvider>
      </div>
    </>
  );
}
