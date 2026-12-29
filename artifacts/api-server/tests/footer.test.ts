// @vitest-environment jsdom
import { act, createElement as h } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("wouter", () => ({
  useLocation: () => ["/", vi.fn()],
  Link: ({ href, children, ...props }: any) => h("a", { href, ...props }, children),
}));
vi.mock("@tanstack/react-query", () => ({
  useQuery: () => ({
    data: {
      contact_info: {
        phone: "08034803504, 08036264607",
        whatsapp: "08035378973, 08034803504",
        email: "sadeeq@outlook.com",
        address: "Raudah Building, Kano",
      },
    },
  }),
}));

import { Footer } from "../../raudah-travels/src/components/layout/Footer";

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
});

describe("Public Footer layout and alignment", () => {
  it("aligns footer content inside max-w-7xl px-4 md:px-8 matching Navbar and booking card", async () => {
    await act(async () => root.render(h(Footer)));
    const footer = container.querySelector("footer")!;
    const inner = Array.from(footer.children).find((el) =>
      el.className.includes("max-w-7xl"),
    ) as HTMLElement;
    expect(inner).toBeDefined();
    expect(inner.className).toContain("px-4");
    expect(inner.className).toContain("md:px-8");
    expect(inner.className).not.toContain("container");
  });

  it("places phone numbers, WhatsApp, and offices in a separate Contact & Offices column alongside Brand, Packages, Support, and Plan your trip", async () => {
    await act(async () => root.render(h(Footer)));
    const footer = container.querySelector("footer")!;
    const topGrid = footer.querySelector(".grid") as HTMLElement;
    expect(topGrid.children).toHaveLength(5);

    const brandCol = topGrid.children[0] as HTMLElement;
    const contactCol = topGrid.children[1] as HTMLElement;
    expect(brandCol.querySelector("a[href^='tel:']")).toBeNull();
    expect(contactCol.textContent).toContain("Contact & Offices");
    expect(contactCol.querySelector("a[href='tel:08036264607']")).not.toBeNull();
    expect(contactCol.querySelector("a[href='https://wa.me/2348034803504']")).not.toBeNull();
    expect(contactCol.querySelector("a[href='mailto:contact@flyraudah.com.ng']")).not.toBeNull();
    expect(footer.querySelector("form")).toBeNull();
    expect(contactCol.textContent).toContain("Head Office");
    expect(contactCol.textContent).toContain("Abuja Office");
    expect(contactCol.textContent).toContain("Niger Republic Office");
    expect(contactCol.querySelector("a[href='tel:08034803504']")).not.toBeNull();
    expect(contactCol.querySelector("a[href='https://wa.me/2348035378973']")).not.toBeNull();
  });
});
