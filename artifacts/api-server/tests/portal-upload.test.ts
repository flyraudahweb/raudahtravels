import { afterEach, expect, it, vi } from "vitest";
import { uploadFile } from "@/lib/upload";

const limit = 2 * 1024 * 1024;
const pdf = (bytes: number) => new File([new Uint8Array(bytes)], "copy.pdf", { type: "application/pdf" });

afterEach(() => vi.unstubAllGlobals());

it("checks the server PDF size boundary before sending any bytes", async () => {
  const send = vi.fn(async () => Response.json({ url: "/api/files/documents/copy.pdf" }));
  vi.stubGlobal("fetch", send);
  await expect(uploadFile(pdf(limit), "documents")).rejects.toThrow("smaller than 2 MB");
  expect(send).not.toHaveBeenCalled();
  await expect(uploadFile(pdf(limit - 1), "documents")).resolves.toBe("/api/files/documents/copy.pdf");
  expect(send).toHaveBeenCalledOnce();
});

it.each([{}, { url: "/api/files/photos/image.jpg" }, { url: "/api/files/passports/" }])(
  "keeps the passport form retryable on an incomplete or mismatched upload reply %o", async reply => {
    vi.stubGlobal("fetch", async () => Response.json(reply));
    await expect(uploadFile(pdf(256), "passports")).rejects.toThrow("upload it again");
  },
);
