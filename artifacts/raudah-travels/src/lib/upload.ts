import imageCompression from "browser-image-compression";

/**
 * Upload a file to Cloudflare R2 via the backend proxy.
 *
 * @param file - The File object to upload
 * @param folder - The R2 folder: "passports" | "photos" | "receipts" | "documents"
 * @returns The URL path to access the file (e.g. "/api/files/receipts/abc-123.jpg")
 */
export async function uploadFile(
  file: File,
  folder: "passports" | "photos" | "receipts" | "documents",
): Promise<string> {
  const maxBytes = 2 * 1024 * 1024;
  if (file.type === "application/pdf" && file.size >= maxBytes) {
    throw new Error("Choose a PDF smaller than 2 MB.");
  }
  if (file.size > 3 * 1024 * 1024) {
    throw new Error("Choose an image up to 3 MB.");
  }

  const ALLOWED_TYPES = [
    "image/jpeg", "image/jpg", "image/png", "image/webp",
    "application/pdf",
  ];
  if (!ALLOWED_TYPES.includes(file.type)) {
    throw new Error("Invalid file type. Please upload a JPG, PNG, WebP, or PDF file.");
  }

  let finalFile = file;

  // If it's an image, apply lossless/high-quality compression before upload
  if (file.type.startsWith("image/")) {
    try {
      const options = {
        maxSizeMB: 1.5,          // Target size is < 1.5MB to ensure it passes backend 2MB limit
        maxWidthOrHeight: 1920,  // Keep high resolution
        useWebWorker: false,     // Avoid CSP issues with CDN-loaded worker scripts
        alwaysKeepResolution: true, // Try to preserve dimensions as much as possible
      };
      finalFile = await imageCompression(file, options);
    } catch (error) {
      console.warn("Image compression failed, falling back to original file", error);
      // fallback to the original file if compression fails
    }
  }

  // Multer stops the stream when the file reaches its 2 MiB limit.
  if (finalFile.size >= maxBytes) {
    throw new Error("The image is still too large. Choose a smaller image or crop it and try again.");
  }

  const formData = new FormData();
  formData.append("file", finalFile);
  formData.append("folder", folder);

  const response = await fetch("/api/files/upload", {
    method: "POST",
    credentials: "include",
    body: formData,
  });

  if (!response.ok) {
    const data = await response.json().catch(() => ({ error: "Upload failed" }));
    throw new Error(data.error || "File upload failed. Please try again.");
  }

  const data = await response.json();
  const url = data?.url;
  const prefix = `/api/files/${folder}/`;
  if (typeof url !== "string" || !url.startsWith(prefix) ||
      !/^[a-zA-Z0-9_-][a-zA-Z0-9._-]{0,179}$/.test(url.slice(prefix.length))) {
    throw new Error("The file could not be confirmed. Please upload it again.");
  }
  return url;
}

export function uploadScannedImage(value: unknown, folder: "passports" | "photos") {
  if (typeof value !== "string" || !value.startsWith("data:")) return Promise.resolve(value);
  const match = /^data:(image\/(?:jpeg|png|webp));base64,([a-z0-9+/=]+)$/i.exec(value);
  if (!match) return Promise.reject(new Error("Scan the document again or upload a JPG, PNG, or WebP image."));
  const bytes = Uint8Array.from(atob(match[2]), (character) => character.charCodeAt(0));
  return uploadFile(new File([bytes], "scan", { type: match[1] }), folder);
}
