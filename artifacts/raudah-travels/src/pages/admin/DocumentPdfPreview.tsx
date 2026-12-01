import { useEffect, useRef, useState } from "react";
import {
  getDocument,
  GlobalWorkerOptions,
  type PDFDocumentProxy,
  type RenderTask,
} from "pdfjs-dist";
import workerUrl from "pdfjs-dist/build/pdf.worker.min.mjs?url";

GlobalWorkerOptions.workerSrc = workerUrl;

export default function DocumentPdfPreview({ url }: { url: string }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const [pdf, setPdf] = useState<PDFDocumentProxy>();
  const [page, setPage] = useState(1);
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState("");

  useEffect(() => {
    const load = getDocument({
      url,
      enableXfa: false,
      maxImageSize: 16_000_000,
      useWasm: false,
    });
    let active = true;
    void load.promise
      .then((document) => {
        if (active) setPdf(document);
      })
      .catch(() => {
        if (active) {
          setError("This PDF could not be opened.");
          setBusy(false);
        }
      });
    return () => {
      active = false;
      void load.destroy().catch(() => undefined);
    };
  }, [url]);

  useEffect(() => {
    if (!pdf) return;
    let active = true;
    let task: RenderTask | undefined;
    setBusy(true);
    setError("");
    void (async () => {
      try {
        const source = await pdf.getPage(page);
        const target = canvas.current;
        if (!active || !target) return;
        const size = source.getViewport({ scale: 1 });
        const scale = Math.min(1500 / size.width, 2100 / size.height, 2);
        const viewport = source.getViewport({ scale });
        target.width = Math.max(1, Math.floor(viewport.width));
        target.height = Math.max(1, Math.floor(viewport.height));
        task = source.render({ canvas: target, viewport });
        await task.promise;
      } catch {
        if (active) setError("This page could not be displayed.");
      } finally {
        if (active) setBusy(false);
      }
    })();
    return () => {
      active = false;
      task?.cancel();
    };
  }, [pdf, page]);

  return (
    <div className="space-y-2">
      {pdf && (
        <div className="flex items-center justify-between gap-2 text-sm">
          <button
            type="button"
            className="rounded-lg border px-3 py-2 disabled:opacity-50"
            disabled={page <= 1}
            onClick={() => setPage(page - 1)}
          >
            Previous
          </button>
          <span>
            Page {page} of {pdf.numPages}
          </span>
          <button
            type="button"
            className="rounded-lg border px-3 py-2 disabled:opacity-50"
            disabled={page >= pdf.numPages}
            onClick={() => setPage(page + 1)}
          >
            Next
          </button>
        </div>
      )}
      {busy && (
        <p role="status" className="text-sm text-slate-600">
          Rendering PDF…
        </p>
      )}
      {error && (
        <p role="alert" className="text-sm text-rose-900">
          {error}
        </p>
      )}
      <div className="max-h-[62dvh] overflow-auto rounded-lg bg-slate-100 p-2">
        <canvas
          aria-label={"PDF page " + page}
          hidden={busy || !!error}
          ref={canvas}
          className="mx-auto block h-auto max-w-full bg-white"
        />
      </div>
    </div>
  );
}
