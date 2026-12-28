export const site = "https://flyraudah.com.ng";
const brand = "Raudah Travels & Tours";
const pages: Record<string, [string, string]> = {
  "/": [
    "Hajj, Umrah, flights and hotels",
    "Plan your pilgrimage from Nigeria, compare flights and hotels, and book Hajj and Umrah packages with Raudah Travels & Tours.",
  ],
  "/packages": [
    "Hajj and Umrah packages",
    "Compare pilgrimage packages, departure cities, accommodation, inclusions and prices.",
  ],
  "/flights": [
    "Search flights",
    "Compare routes and fares for one-way, round-trip and multi-city flights.",
  ],
  "/hotels": [
    "Find hotels",
    "Search for hotels by destination, stay dates and room preferences.",
  ],
  "/about": [
    "About Raudah",
    "Get to know our travel agency and the services we provide for pilgrims and travellers.",
  ],
  "/contact": [
    "Contact us",
    "Reach the Raudah team for help with flights, hotels and pilgrimage bookings.",
  ],
  "/faq": [
    "Frequently asked questions",
    "Find answers to common questions about planning and booking your trip.",
  ],
  "/privacy": [
    "Privacy policy",
    "Learn how Raudah handles your personal information.",
  ],
  "/terms": [
    "Terms and conditions",
    "Read the terms and conditions for using FlyRaudah.",
  ],
};
export type SearchPackage = {
  type: string;
  id: string;
  name: string;
  description: string;
  isActive: boolean;
  status: string;
  countdownEnabled?: boolean | null;
  countdownExpiry?: string | null;
  isRegistrationClosed?: boolean;
};
export const packagePath = /^\/packages\/([A-Za-z0-9_-]{1,128})$/;
function visible(p: SearchPackage) {
  return (
    p.isActive &&
    p.status === "active" &&
    !p.isRegistrationClosed &&
    !(
      p.countdownEnabled &&
      p.countdownExpiry &&
      Date.parse(p.countdownExpiry) <= Date.now()
    ) &&
    packagePath.test("/packages/" + p.id) &&
    !!p.name.trim()
  );
}

export function metadata(path: string, pkg?: SearchPackage) {
  const page = Object.hasOwn(pages, path) ? pages[path] : undefined;
  if (page)
    return {
      title: page[0] + " | " + brand,
      description: page[1],
      canonical: site + path,
    };
  if (pkg && path === "/packages/" + pkg.id && visible(pkg)) {
    const name = pkg.name.trim();
    const description =
      pkg.description.replace(/\s+/g, " ").trim().slice(0, 180) ||
      "View the itinerary and booking information for " + name + ".";
    const canonical = site + path;
    return {
      title: name + " | " + brand,
      description,
      canonical,
      structured: {
        "@context": "https://schema.org",
        "@type": "WebPage",
        url: canonical,
        name,
        description,
        ...(["umrah", "hajj"].includes(pkg.type)
          ? {
              mainEntity: {
                "@type": "TouristTrip",
                name,
                description,
                url: canonical,
              },
            }
          : {}),
        publisher: { "@type": "TravelAgency", name: brand, url: site + "/" },
      },
    };
  }
  return { title: brand, description: "", canonical: "" };
}
export type Metadata = ReturnType<typeof metadata>;
export function sitemap(packages: SearchPackage[]) {
  const paths = [
    ...Object.keys(pages),
    ...packages.filter(visible).map((p) => "/packages/" + p.id),
  ];
  return (
    '<?xml version="1.0" encoding="UTF-8"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">' +
    paths.map((path) => "<url><loc>" + site + path + "</loc></url>").join("") +
    "</urlset>"
  );
}
export const robots =
  "User-agent: *\nAllow: /\nSitemap: " + site + "/sitemap.xml\n";
function escape(value: string) {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}
export function headTags(meta: Metadata) {
  const tags = ["<title>" + escape(meta.title) + "</title>"];
  if (!meta.canonical)
    tags.push('<meta data-portal name="robots" content="noindex, nofollow">');
  else {
    tags.push(
      '<link data-portal rel="canonical" href="' + meta.canonical + '">',
      '<meta data-portal name="description" content="' +
        escape(meta.description) +
        '">',
      '<meta data-portal property="og:title" content="' +
        escape(meta.title) +
        '">',
      '<meta data-portal property="og:description" content="' +
        escape(meta.description) +
        '">',
      '<meta data-portal property="og:url" content="' + meta.canonical + '">',
      '<meta data-portal property="og:image" content="' +
        site +
        '/opengraph.jpg">',
    );
    if (meta.structured)
      tags.push(
        '<script data-portal type="application/ld+json">' +
          JSON.stringify(meta.structured).replaceAll("<", "\\u003c") +
          "</script>",
      );
  }
  return tags.join("\n");
}
