import { beforeAll, afterAll, expect, it } from "vitest";
import { mkdtemp, writeFile, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { once } from "node:events";
import path from "node:path";
import express from "express";
import { invalidatePublicCatalogue, servePublicSite } from "../src/services/publicSite";

const pkg = {
  type: "umrah",
  id: "umrah-1",
  name: "A & B </title><script>bad()</script>",
  description: "</script><img src=x> $&",
  status: "active",
  isActive: true,
};
let published = true;
const app = express();
let dir: string, origin: string, server: ReturnType<typeof app.listen>;
beforeAll(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "raudah-site-"));
  await mkdir(path.join(dir, "assets"));
  await writeFile(path.join(dir, "assets", "index-12345678.js"), "/* test */");
  await writeFile(
    path.join(dir, "index.html"),
    "<html><head><title>Original</title></head><body>SPA</body></html>",
  );
  servePublicSite(app, dir, "default-src 'self'", async () => [
    { ...pkg, isActive: published },
    { ...pkg, id: "draft", status: "draft" },
    {
      ...pkg,
      id: "old",
      countdownEnabled: true,
      countdownExpiry: "2020-01-01",
    },
    { ...pkg, id: "inactive", isActive: false },
  ]);
  server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  origin = "http://127.0.0.1:" + (server.address() as { port: number }).port;
});
afterAll(async () => {
  server.close();
  await rm(dir, { recursive: true, force: true });
});
it("renders public metadata safely without query strings", async () => {
  const home = await (await fetch(origin + "/?ref=private")).text();
  expect(home).toContain('rel="canonical" href="https://flyraudah.com.ng/"');
  expect(home).not.toContain("private");
  const response = await fetch(origin + "/packages/umrah-1");
  const html = await response.text();
  expect(html).not.toContain("<script>bad()");
  expect(html).not.toContain("<img");
  expect(html).toContain("TouristTrip");
  expect(response.headers.get("content-security-policy")).toBe(
    "default-src 'self'",
  );
  const json = html.match(/application\/ld\+json">(.+?)<\/script>/)![1];
  expect(JSON.parse(json).mainEntity.name).toBe(pkg.name);
});
it.each([
  "/dashboard",
  "/admin",
  "/agent",
  "/packages/draft",
  "/packages/old",
  "/packages/inactive",
  "/sign-in",
  "/flights/checkout/private",
  "/hotels/confirmation/secret",
  "/travel/bookings/123",
  "/payments/return",
  "/verify",
])("protects %s", async (route) => {
  const response = await fetch(origin + route);
  expect(response.headers.get("cache-control")).toContain("no-store");
  expect(response.headers.get("x-robots-tag")).toContain("noindex");
  expect(await response.text()).not.toContain("canonical");
});
it("sitemaps only public entries and preserves asset failures", async () => {
  const xml = await (await fetch(origin + "/sitemap.xml")).text();
  expect(xml).toContain("/packages/umrah-1");
  expect(xml).not.toMatch(/draft|inactive|old|admin|dashboard|agent|sign-in/);
  expect(await (await fetch(origin + "/robots.txt")).text()).toContain(
    "https://flyraudah.com.ng/sitemap.xml",
  );
  expect(
    (await fetch(origin + "/assets/index-12345678.js")).headers.get(
      "cache-control",
    ),
  ).toContain("immutable");
  const missing = await fetch(origin + "/assets/missing.js");
  expect(missing.status).toBe(404);
  expect(missing.headers.get("cache-control")).toBe("no-store");
});

it("refreshes cached sitemap and package metadata immediately after unpublishing", async () => {
  const xml = () => fetch(origin + "/sitemap.xml").then(r => r.text());
  expect(await xml()).toContain("/packages/umrah-1");
  try {
    published = false;
    invalidatePublicCatalogue();
    expect(await xml()).not.toContain("/packages/umrah-1");
    expect(await (await fetch(origin + "/packages/umrah-1")).text()).toContain("noindex");
  } finally {
    published = true;
    invalidatePublicCatalogue();
  }
});
