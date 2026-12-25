// @vitest-environment jsdom
import { act, createElement as h } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import BatchPassportUpload, { type BatchPilgrim } from "../../raudah-travels/src/components/BatchPassportUpload";
import { uploadFile } from "@/lib/upload";

vi.mock("@/lib/upload", () => ({ uploadFile: vi.fn() }));

it("waits for replacement documents and keeps the traveller's flight and upgrades", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  const ready = vi.fn();
  const pilgrim = {
    id: "first", firstName: "Test", lastName: "Traveller", status: "done",
    passportCopyUrl: "old", profilePhotoUrl: "photo", specialRequestAddonIds: ["two_person_room"],
    packageDateId: "flight1",
  } as BatchPilgrim;
  let finish!: (value: string) => void;
  vi.mocked(uploadFile).mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
  try {
    await act(async () => root.render(h(BatchPassportUpload, {
      initialPilgrims: [pilgrim], onBatchReady: ready, onCancel: vi.fn(),
      formConfig: name => ({ visible: name === "passportCopyUrl", required: false }),
    })));
    const row = Array.from(container.querySelectorAll<HTMLElement>("*")).find(
      element => element.textContent?.trim() === "Test Traveller" && !element.children.length,
    );
    await act(async () => row!.click());
    const input = container.querySelector<HTMLInputElement>('input[accept*="pdf"]')!;
    const next = Array.from(container.querySelectorAll("button")).find(b => b.textContent?.includes("Continue with"))!;
    Object.defineProperty(input, "files", { value: [new File(["test"], "test.pdf")] });
    await act(async () => { input.dispatchEvent(new Event("change", { bubbles: true })); });
    expect(next.disabled).toBe(true);
    await act(async () => finish("replacement"));
    await act(async () => next.click());
    expect(ready).toHaveBeenCalledWith([{ ...pilgrim, passportCopyUrl: "replacement" }]);
  } finally {
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  }
});
