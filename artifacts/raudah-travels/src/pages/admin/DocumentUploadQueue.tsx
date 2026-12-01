import { Check, FileUp, TriangleAlert, X } from "lucide-react";

export type DocumentUpload = {
  name: string;
  state: "queued" | "uploading" | "saving" | "done" | "failed";
  percent?: number;
  error?: string;
};

export function sendDocument(
  url: string,
  body: FormData,
  update: (progress: Omit<DocumentUpload, "name">) => void,
) {
  return new Promise<void>((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    const unavailable = (message: string) => reject(new Error(message));
    xhr.upload.onprogress = (event) => {
      update({
        state: "uploading",
        percent:
          event.lengthComputable && event.total > 0
            ? Math.min(100, Math.round((event.loaded / event.total) * 100))
            : undefined,
      });
    };
    xhr.upload.onload = () => update({ state: "saving", percent: 100 });
    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) resolve();
      else
        unavailable(
          typeof xhr.response?.error === "string"
            ? xhr.response.error
            : "Upload failed.",
        );
    };
    xhr.onerror = () =>
      unavailable("Connection lost. Check the folder before trying again.");
    xhr.ontimeout = () =>
      unavailable("Upload timed out. Check the folder before trying again.");
    xhr.onabort = () => unavailable("Upload interrupted.");
    xhr.open("POST", url);
    xhr.responseType = "json";
    xhr.timeout = 180000;
    xhr.send(body);
  });
}

export default function DocumentUploadQueue({
  files,
  dismiss,
}: {
  files: DocumentUpload[];
  dismiss: () => void;
}) {
  const complete = files.filter((file) => file.state === "done").length;
  const failed = files.filter((file) => file.state === "failed").length;
  const finished = complete + failed === files.length;
  if (!files.length) return null;
  return (
    <section
      aria-label="File transfers"
      className="overflow-hidden rounded-xl border border-indigo-200 bg-white shadow-sm"
    >
      <div className="flex items-center gap-3 border-b border-indigo-100 bg-indigo-50 px-4 py-3">
        <FileUp
          className="shrink-0 text-indigo-800"
          size={20}
          aria-hidden="true"
        />
        <div role="status" className="min-w-0 flex-1 text-sm">
          <p className="font-bold text-indigo-950">
            {finished ? "File transfers finished" : "Uploading files"}
          </p>
          <p className="text-xs text-slate-600">
            {complete} of {files.length} saved
            {failed > 0 ? ` · ${failed} failed` : ""}
          </p>
        </div>
        {finished && (
          <button
            type="button"
            aria-label="Dismiss transfer report"
            className="rounded-lg p-2 text-indigo-800 hover:bg-indigo-100"
            onClick={dismiss}
          >
            <X size={17} />
          </button>
        )}
      </div>
      <ul className="max-h-60 divide-y divide-slate-100 overflow-auto">
        {files.map((file, index) => (
          <li key={index} className="space-y-1.5 px-4 py-2.5">
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-sm">
              <span className="min-w-0 flex-1 break-words font-medium text-slate-900">
                {file.name}
              </span>
              {file.state === "done" ? (
                <span className="flex items-center gap-1 text-xs text-emerald-800">
                  <Check size={14} /> Saved
                </span>
              ) : file.state === "failed" ? (
                <span className="flex items-center gap-1 text-xs text-rose-800">
                  <TriangleAlert size={14} /> Failed
                </span>
              ) : (
                <span className="text-xs tabular-nums text-slate-600">
                  {file.state === "queued"
                    ? "Queued"
                    : file.state === "saving"
                      ? "Saving to library…"
                      : file.percent === undefined
                        ? "Uploading…"
                        : `${file.percent}%`}
                </span>
              )}
            </div>
            {(file.state === "uploading" || file.state === "saving") && (
              <progress
                aria-label={`Upload progress for ${file.name}`}
                max={100}
                value={file.percent}
                className="block h-2 w-full overflow-hidden rounded-full accent-indigo-700"
              />
            )}
            {file.error && (
              <p className="text-xs text-rose-800">{file.error}</p>
            )}
          </li>
        ))}
      </ul>
    </section>
  );
}
