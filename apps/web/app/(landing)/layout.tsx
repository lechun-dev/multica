import { LocaleProvider } from "@/features/landing/i18n";
import { LocaleSuggestion } from "@/features/landing/site/locale-suggestion";
import { getRequestLocale } from "@/lib/request-locale";
import { PRODUCT_NAME } from "@/config/product-brand";

const jsonLd = {
  "@context": "https://schema.org",
  "@graph": [
    {
      "@type": "Organization",
      name: PRODUCT_NAME,
      url: "https://mission.lechun.cc",
      sameAs: ["https://github.com/lechun-dev/multica"],
    },
    {
      "@type": "SoftwareApplication",
      name: PRODUCT_NAME,
      applicationCategory: "ProjectManagement",
      operatingSystem: "Web",
      description:
        "Source-available project management platform that turns coding agents into real teammates.",
      offers: {
        "@type": "Offer",
        price: "0",
        priceCurrency: "USD",
      },
    },
  ],
};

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
        dangerouslySetInnerHTML={{ __html: JSON.stringify(jsonLd) }}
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
