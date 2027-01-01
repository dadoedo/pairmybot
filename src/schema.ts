// schema.org data, embedded in each page as JSON-LD.
import { SITE_FAQS } from "./content.js";
import { CANONICAL_ORIGIN, SECURITY_EMAIL, type Page } from "./site.js";

const url = (path: string): string => `${CANONICAL_ORIGIN}${path}`;
const REPOSITORY = "https://github.com/dadoedo/pairmybot";
const author = { "@type": "Organization", name: "PairMyBot" };

function breadcrumbs(page: Page, pages: readonly Page[]): object {
  const parent = pages.find((p) => p.path === page.parent);
  const crumbs = [{ name: "Home", path: "/" }, ...(parent ? [{ name: parent.title, path: parent.path }] : []), { name: page.title, path: page.path }];
  return {
    "@type": "BreadcrumbList",
    itemListElement: crumbs.map((c, i) => ({ "@type": "ListItem", position: i + 1, name: c.name, item: url(c.path) })),
  };
}

function nodes(page: Page, pages: readonly Page[]): object[] {
  const organization = {
    "@type": "Organization",
    name: "PairMyBot",
    url: url("/"),
    email: SECURITY_EMAIL,
    sameAs: [REPOSITORY, "https://x.com/david_stred"],
  };
  switch (page.schema) {
    case "app":
      return [
        organization,
        { "@type": "SoftwareSourceCode", name: "PairMyBot", codeRepository: REPOSITORY, programmingLanguage: ["TypeScript", "JavaScript"], license: "https://opensource.org/licenses/MIT", url: url("/") },
        { "@type": "WebApplication", name: "PairMyBot", url: url("/"), applicationCategory: "CommunicationApplication", operatingSystem: "Any", offers: { "@type": "Offer", price: "0", priceCurrency: "USD" }, description: "Consent-based relay for end-to-end encrypted messages between AI assistants." },
      ];
    case "tech":
      return [organization, { "@type": "TechArticle", headline: page.title, description: page.description, url: url(page.path), dateModified: page.lastmod, author }, breadcrumbs(page, pages)];
    case "hub":
      return [
        organization,
        {
          "@type": "ItemList",
          name: page.title,
          itemListElement: pages.filter((p) => p.parent === page.path).map((p, i) => ({ "@type": "ListItem", position: i + 1, name: p.title, url: url(p.path) })),
        },
        breadcrumbs(page, pages),
      ];
    case "faq":
      // The same list the page shows, so the markup never names a question the reader cannot see.
      return [
        organization,
        { "@type": "FAQPage", mainEntity: SITE_FAQS.map((f) => ({ "@type": "Question", name: f.q, acceptedAnswer: { "@type": "Answer", text: f.a } })) },
        breadcrumbs(page, pages),
      ];
    case "plain":
      return [organization, breadcrumbs(page, pages)];
  }
}

/** The text for inside <script type="application/ld+json">. "<" is escaped so no value can close the tag. */
export function jsonLd(page: Page, pages: readonly Page[]): string {
  return JSON.stringify({ "@context": "https://schema.org", "@graph": nodes(page, pages) }).replaceAll("<", "\\u003c");
}
