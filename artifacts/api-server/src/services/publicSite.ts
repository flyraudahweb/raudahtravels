import { readFile } from "node:fs/promises";
import path from "node:path";
import express, { type Express } from "express";
import {
  headTags,
  metadata,
  packagePath,
  robots,
  sitemap,
  type SearchPackage,
} from "../lib/publicMetadata";

let publicationRevision = 0;
export function invalidatePublicCatalogue() {
  publicationRevision++;
}

export function servePublicSite(
  app: Express,
  dir: string,
  csp: string,
  load: () => Promise<SearchPackage[]>,
) {
  let catalogue: Promise<SearchPackage[]> | undefined;
  let expires = 0;
  let revision = -1;
  function packages() {
    if (!catalogue || revision !== publicationRevision || Date.now() >= expires) {
      revision = publicationRevision;
      expires = Date.now() + 30000;
      catalogue = load()
        .catch(() => null)
        .then((rows) => rows ?? []);
    }
    return catalogue;
  }
  // Metadata must not hold up booking access during a database cold start.
  async function pagePackage(id: string) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const rows = await Promise.race([
        packages(),
        new Promise<SearchPackage[]>((resolve) => {
          timer = setTimeout(() => resolve([]), 750);
        }),
      ]);
      return rows.find((p) => p.id === id);
    } finally {
      clearTimeout(timer);
    }
  }
  app.get("/robots.txt", (_req, res) => res.type("text/plain").send(robots));
  app.get("/sitemap.xml", async (_req, res) => {
    res
      .set("Cache-Control", "private, no-cache")
      .type("application/xml")
      .send(sitemap(await packages()));
  });
  const files = express.static(dir, {
    index: false,
    setHeaders(res, filename) {
      if (/[/\\]assets[/\\].+-[\w-]{8,}\.[a-z0-9]+$/i.test(filename)) {
        res.setHeader("Cache-Control", "public, max-age=31536000, immutable");
      } else if (path.extname(filename) === ".html") {
        res.setHeader("Cache-Control", "private, no-store");
        res.setHeader("Content-Security-Policy", csp);
        res.setHeader("X-Robots-Tag", "noindex, nofollow");
      }
    },
  });
  app.use((req, res, next) =>
    req.path === "/" || req.path === "/index.html"
      ? next()
      : files(req, res, next),
  );
  app.use("/assets", (_req, res) =>
    res
      .set("Cache-Control", "no-store")
      .status(404)
      .type("text/plain")
      .send("Asset unavailable"),
  );
  let shell: string | undefined;
  app.get(/(.*)/, async (req, res, next) => {
    try {
      shell ??= await readFile(path.join(dir, "index.html"), "utf8");
      const id = packagePath.exec(req.path)?.[1];
      const pkg = id ? await pagePackage(id) : undefined;
      const meta = metadata(req.path, pkg);
      res.set("Content-Security-Policy", csp);
      res.set(
        "Cache-Control",
        meta.canonical ? "private, no-cache" : "private, no-store",
      );
      if (!meta.canonical) res.set("X-Robots-Tag", "noindex, nofollow");
      res
        .type("html")
        .send(shell.replace(/<title>.*?<\/title>/i, () => headTags(meta)));
    } catch (error) {
      next(error);
    }
  });
}
