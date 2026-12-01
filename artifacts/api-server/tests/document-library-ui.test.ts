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
    const layout = container.querySelector<HTMLSelectElement>(
      '[aria-label="Document layout"]',
    )!;
    expect([...layout.options].map((option) => option.text)).toEqual([
      "List",
      "Details",
      "Small icons",
      "Medium icons",
      "Large icons",
    ]);
    await act(async () => {
      layout.value = "large";
      layout.dispatchEvent(new Event("change", { bubbles: true }));
    });
    const registration = [...container.querySelectorAll("button")].find(
      (button) => button.textContent?.trim() === "Registration",
    );
    await act(async () => registration?.click());
    expect(
      container.querySelector('input[type="file"][multiple]'),
    ).not.toBeNull();
    expect(
      container.querySelector<HTMLSelectElement>(
        '[aria-label="Document layout"]',
      )?.value,
    ).toBe("large");
    const search = container.querySelector<HTMLInputElement>(
      '[aria-label="Search documents"]',
    )!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        "value",
      )!.set!.call(search, "  Visa Lagos  ");
      search.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await vi.waitFor(() =>
      expect(
        request.mock.calls.some(([url]) => {
          if (!url.includes("/registration/items?")) return false;
          const args = new URL(url, "https://example.test").searchParams;
          return (
            args.get("q") === "Visa Lagos" &&
            args.get("bookingId") === "test-booking"
          );
        }),
      ).toBe(true),
    );
    let transfer: MockUpload | undefined;
    class MockUpload {
      upload = { onprogress: (_event: ProgressEvent) => {}, onload: () => {} };
      onload = () => {};
      status = 201;
      body?: FormData;
      path = "";
      open(_method: string, path: string) {
        this.path = path;
      }
      send(body: FormData) {
        this.body = body;
        transfer = this;
      }
    }
    vi.stubGlobal("XMLHttpRequest", MockUpload);
    const input = container.querySelector<HTMLInputElement>(
      'input[type="file"][multiple]',
    )!;
    const receipt = new File(["receipt"], "receipt.txt", {
      type: "text/plain",
    });
    Object.defineProperty(input, "files", { value: [receipt] });
    await act(async () =>
      input.dispatchEvent(new Event("change", { bubbles: true })),
    );
    expect(transfer).toBeUndefined();
    const form = document.querySelector<HTMLFormElement>(
      '[role="dialog"] form',
    )!;
    form.querySelector<HTMLSelectElement>('[name="category"]')!.value =
      "Receipt";
    form.querySelector<HTMLInputElement>('[name="tags"]')!.value =
      "December, group, December";
    await act(async () =>
      form.dispatchEvent(
        new Event("submit", { bubbles: true, cancelable: true }),
      ),
    );
    expect(transfer?.path).toContain("/registration/files");
    expect(JSON.parse(String(transfer?.body?.get("data")))).toEqual({
      parent: null,
      meta: {
        bookingKind: "ota",
        bookingId: "test-booking",
        category: "Receipt",
        tags: ["December", "group"],
      },
    });
    await act(async () =>
      transfer?.upload.onprogress(
        new ProgressEvent("progress", {
          loaded: 40,
          total: 100,
          lengthComputable: true,
        }),
      ),
    );
    expect(container.querySelector("progress")?.value).toBe(40);
    await act(async () => transfer?.upload.onload());
    expect(container.textContent).toContain("Saving to library");
    await act(async () => transfer?.onload());
    expect(container.textContent).toContain("1 of 1 saved");
  } finally {
    await act(async () => root.unmount());
    client.clear();
    localStorage.removeItem("document-library-layout:library-staff");
    container.remove();
    vi.unstubAllGlobals();
  }
});

it("opens folder information from the context menu and shows size and immediate contents", async () => {
  route.search = "";
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const operations: unknown[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, options?: RequestInit) => {
      if (url.endsWith("/operations")) {
        operations.push(JSON.parse(String(options?.body)));
        return Response.json({ ok: true });
      }
      if (url.endsWith("/departments"))
        return Response.json({
          departments: [
            {
              id: "visa",
              name: "Visa Processing",
              permissions: ["view", "edit"],
            },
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
            tags: [],
          },
          {
            id: "archive",
            department_id: "visa",
            kind: "folder",
            name: "Archive",
            tags: [],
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
    const folderActions = [...document.querySelectorAll("button")].find(
      (button) => button.textContent === "Folder actions",
    );
    await act(async () => folderActions?.click());
    const archive = container.querySelector<HTMLInputElement>(
      '[aria-label="Select Archive"]',
    );
    expect(archive).not.toBeNull();
    await act(async () => archive?.click());
    const rename = [...container.querySelectorAll("button")].find(
      (button) => button.textContent === "Rename",
    );
    expect(rename).toBeDefined();
    await act(async () => rename?.click());
    const form = document.querySelector('[role="dialog"] form');
    expect(form).not.toBeNull();
    await act(async () =>
      form?.dispatchEvent(
        new Event("submit", { bubbles: true, cancelable: true }),
      ),
    );
    expect(operations).toEqual([
      { ids: ["arrivals"], change: { action: "rename", name: "Arrivals" } },
    ]);
  } finally {
    await act(async () => root.unmount());
    client.clear();
    container.remove();
    route.search = "bookingKind=ota&bookingId=test-booking";
    vi.unstubAllGlobals();
  }
});
