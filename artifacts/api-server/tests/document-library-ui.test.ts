// @vitest-environment jsdom
import { createElement, act } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { expect, it, vi } from "vitest";
import AdminDocumentLibrary from "../../raudah-travels/src/pages/admin/AdminDocumentLibrary";

vi.mock("@clerk/react", () => ({
  useUser: () => ({ isSignedIn: true, user: { id: "library-staff" } }),
}));
const route = vi.hoisted(() => ({
  search: "bookingKind=ota&bookingId=test-booking",
}));
vi.mock("wouter", () => ({ useSearch: () => route.search }));

it("scopes an OTA booking library to its booking and shows actions based on the department grants", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const request = vi.fn(async (url: string) => {
    if (url.endsWith("/departments"))
      return Response.json({
        departments: [
          { id: "visa", name: "Visa Processing", permissions: ["view"] },
          {
            id: "registration",
            name: "Registration",
            permissions: ["view", "upload"],
          },
        ],
        superAdmin: false,
      });
    if (url.includes("/uploaders")) return Response.json({ staff: [] });
    return Response.json({ items: [], breadcrumbs: [], hasMore: false });
  });
  vi.stubGlobal("fetch", request);
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () =>
      root.render(
        createElement(
          QueryClientProvider,
          { client },
          createElement(AdminDocumentLibrary),
        ),
      ),
    );
    await act(async () =>
      vi.waitFor(() =>
        expect(request).toHaveBeenCalledWith(
          expect.stringContaining("/visa/items?"),
          expect.anything(),
        ),
      ),
    );
    const first = request.mock.calls
      .map(([url]) => url)
      .find((url) => url.includes("/visa/items?"));
    expect(first).toContain("bookingKind=ota");
    expect(first).toContain("bookingId=test-booking");
    expect(container.querySelector('input[type="file"]')).toBeNull();
    expect(container.textContent).not.toContain("New department");
    const registration = [...container.querySelectorAll("button")].find(
      (button) => button.textContent?.trim() === "Registration",
    );
    await act(async () => registration?.click());
    expect(
      container.querySelector('input[type="file"][multiple]'),
    ).not.toBeNull();
  } finally {
    await act(async () => root.unmount());
    client.clear();
    container.remove();
    vi.unstubAllGlobals();
  }
});

it("opens folder information from the context menu and shows size and immediate contents", async () => {
  route.search = "";
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      if (url.endsWith("/departments"))
        return Response.json({
          departments: [
            { id: "visa", name: "Visa Processing", permissions: ["view"] },
          ],
          superAdmin: false,
        });
      if (url.includes("/uploaders")) return Response.json({ staff: [] });
      if (url.includes("/folders/arrivals/info"))
        return Response.json({
          name: "Arrivals",
          files: 2,
          folders: 1,
          bytes: "1536",
          hasMore: false,
          items: [
            {
              id: "manifest",
              kind: "file",
              name: "Manifest.pdf",
              size_bytes: 1024,
            },
          ],
        });
      return Response.json({
        items: [
          {
            id: "arrivals",
            department_id: "visa",
            kind: "folder",
            name: "Arrivals",
          },
        ],
        breadcrumbs: [],
        hasMore: false,
      });
    }),
  );
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () =>
      root.render(
        createElement(
          QueryClientProvider,
          { client },
          createElement(AdminDocumentLibrary),
        ),
      ),
    );
    const trigger = await vi.waitFor(() => {
      const target = container.querySelector(
        '[aria-label="Folder information for Arrivals"]',
      );
      expect(target).not.toBeNull();
      return target as HTMLButtonElement;
    });
    await act(async () =>
      trigger
        .closest("li")
        ?.dispatchEvent(
          new MouseEvent("contextmenu", { bubbles: true, cancelable: true }),
        ),
    );
    const menuItem = [
      ...document.querySelectorAll<HTMLElement>('[role="menuitem"]'),
    ].find((item) => item.textContent?.includes("Folder information"));
    expect(menuItem).toBeDefined();
    await act(async () => menuItem?.click());
    await vi.waitFor(() => {
      const dialog = document.querySelector('[role="dialog"]');
      expect(dialog?.textContent).toContain("1.5 KB");
      expect(dialog?.textContent).toContain("Manifest.pdf");
    });
  } finally {
    await act(async () => root.unmount());
    client.clear();
    container.remove();
    route.search = "bookingKind=ota&bookingId=test-booking";
    vi.unstubAllGlobals();
  }
});
