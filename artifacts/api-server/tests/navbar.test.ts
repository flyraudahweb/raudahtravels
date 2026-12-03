// @vitest-environment jsdom
import { act, createElement as h } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  signedIn: false,
  role: "user",
  path: "/",
}));

vi.mock("wouter", () => ({
  Link: ({ href, children, ...props }: any) => h("a", { href, ...props }, children),
  useRoute: (pattern: string) => [pattern === "/" ? state.path === "/" : false, {}],
}));
vi.mock("@clerk/react", () => ({
  useUser: () => ({ isSignedIn: state.signedIn, isLoaded: true }),
  UserButton: () => h("div", { "data-testid": "clerk-user-button" }, "User"),
}));
vi.mock("@workspace/api-client-react", () => ({
  useGetProfile: () => ({ data: { id: "u1", role: state.role } }),
  getGetProfileQueryKey: () => ["profile"],
}));

import { Navbar } from "../../raudah-travels/src/components/layout/Navbar";

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  state.signedIn = false;
  state.role = "user";
  state.path = "/";
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
});

describe("Public Navbar layout and default styling", () => {
  it("renders a solid white navbar by default at scrollY = 0 without the desktop top info bar", async () => {
    await act(async () => root.render(h(Navbar)));
    const header = container.querySelector("header")!;
    expect(header).not.toBeNull();
    expect(header.className).toContain("bg-white/95");
    expect(header.className).toContain("border-[#DCE3F0]");
    expect(header.className).not.toContain("bg-transparent");

    // Desktop & mobile top info bars removed
    expect(header.textContent).not.toContain("38°C");
    expect(header.textContent).not.toContain("Makkah");
    expect(header.textContent).not.toContain("08036264607");
    expect(header.textContent).not.toContain("08034803504");
  });

  it("shows both phone numbers inside the mobile sidebar drawer when opened", async () => {
    await act(async () => root.render(h(Navbar)));
    const menuBtn = container.querySelector('[data-testid="button-mobile-menu"]') as HTMLButtonElement;
    expect(menuBtn).not.toBeNull();
    await act(async () => menuBtn.click());

    const dialog = document.body.querySelector('[role="dialog"]') as HTMLElement;
    expect(dialog).not.toBeNull();
    expect(dialog.querySelector('a[href="tel:08036264607"]')?.textContent).toContain("08036264607");
    expect(dialog.querySelector('a[href="tel:08034803504"]')?.textContent).toContain("08034803504");
  });

  it("aligns the main nav row using the same max-w-7xl px-4 md:px-8 container as the booking card", async () => {
    await act(async () => root.render(h(Navbar)));
    const header = container.querySelector("header")!;
    const navRow = Array.from(header.children).find((el) => el.querySelector("nav")) as HTMLElement;
    expect(navRow).toBeDefined();
    expect(navRow.className).toContain("max-w-7xl");
    expect(navRow.className).toContain("px-4");
    expect(navRow.className).toContain("md:px-8");
    expect(navRow.className).not.toContain("container");

    // Logo sits cleanly without invert filter on white background
    const logo = header.querySelector('img[alt="Raudah Travels & Tours"]') as HTMLImageElement;
    expect(logo.getAttribute("style")).toBeNull();
  });
});
