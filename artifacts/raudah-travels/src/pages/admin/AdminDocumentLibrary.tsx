import { lazy, Suspense, useEffect, useState, type FormEvent } from "react";
import { useUser } from "@clerk/react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useSearch } from "wouter";
import {
  ArrowLeft,
  FileText,
  Folder,
  FolderOpen,
  Grid2X2,
  Search,
  UploadCloud,
} from "lucide-react";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";

const DocumentPdfPreview = lazy(() => import("./DocumentPdfPreview"));
const base = "/api/admin/document-library";
const field =
  "min-h-10 w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm";
const button =
  "rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm font-semibold text-indigo-900 hover:bg-indigo-50 disabled:opacity-50";
const primary =
  "rounded-lg bg-[#2D3199] px-4 py-2 text-sm font-semibold text-white hover:bg-indigo-900 disabled:opacity-50";
const views = {
  folder: "Folders",
  recent: "Recent",
  starred: "Starred",
  shared: "Shared",
  trash: "Recycle bin",
  activity: "Activity",
  access: "Access",
} as const;
const permissions = {
  view: "View file listings and details",
  upload: "Upload",
  edit: "Edit and move",
  delete: "Delete and restore",
  download: "Open previews and download",
  folders: "Create folders",
  share: "Share",
  manage: "Manage access",
};
type Scope = {
  bookingKind?: "package" | "ota";
  bookingId?: string;
  customerId?: string;
  paymentId?: string;
};
type Department = { id: string; name: string; permissions: string[] };
type Item = {
  id: string;
  department_id: string;
  department_name: string;
  kind: "file" | "folder";
  name: string;
  category: string;
  notes: string;
  tags: string[];
  starred: boolean;
  shared_download: boolean;
  reference?: string;
  customer_name?: string;
  uploader_name?: string;
  size_bytes?: number;
  booking_kind?: string;
  booking_id?: string;
  customer_id?: string;
  payment_id?: string;
  passenger?: string;
  deleted_at?: string;
  purge_started_at?: string;
};
type Listing = {
  items: Item[];
  breadcrumbs: { id: string; name: string }[];
  hasMore: boolean;
};
type Version = {
  version: number;
  size_bytes: number;
  created_at: string;
  uploader_name?: string;
};
type Member = {
  id: string;
  full_name: string;
  email: string;
  permissions: string[];
};
type Activity = {
  usage: {
    files: number;
    versions: number;
    bytes: string;
    trash_bytes: string;
  };
  events: {
    id: string;
    action: string;
    created_at: string;
    actor_name?: string;
    name?: string;
  }[];
  hasMore: boolean;
};

async function api<T>(path: string, options?: RequestInit): Promise<T> {
  const response = await fetch(base + path, { ...options, cache: "no-store" });
  if (!response.ok)
    throw new Error(
      (await response.json().catch(() => ({}))).error ||
        "Document library unavailable.",
    );
  return response.json();
}
const write = <T,>(path: string, body: unknown, method = "POST") =>
  api<T>(path, {
    method,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
const formatBytes = (n: string | number) =>
  Number(n) >= 1048576
    ? (Number(n) / 1048576).toFixed(1) + " MB"
    : Math.ceil(Number(n) / 1024) + " KB";
const stamp = (value: string) => new Date(value).toLocaleString("en-NG");

export function useDocumentLibraryAccess() {
  const { user, isSignedIn } = useUser();
  return useQuery({
    queryKey: ["document-library", user?.id, "departments"],
    enabled: !!isSignedIn && !!user?.id,
    gcTime: 0,
    queryFn: ({ signal }) =>
      api<{ departments: Department[]; superAdmin: boolean }>("/departments", {
        signal,
      }),
  });
}
export function DocumentLibraryPanel({ scope }: { scope: Scope }) {
  const access = useDocumentLibraryAccess();
  const [open, setOpen] = useState(false);
  if (!access.data?.departments.length) return null;
  return (
    <section className="rounded-xl border bg-white p-3">
      <button
        type="button"
        aria-expanded={open}
        className={button}
        onClick={() => setOpen(!open)}
      >
        Department documents
      </button>
      {open && (
        <div className="mt-3">
          <DocumentLibrary scope={scope} />
        </div>
      )}
    </section>
  );
}

export function DocumentLibraryRecordButton({ scope }: { scope: Scope }) {
  const access = useDocumentLibraryAccess();
  const [open, setOpen] = useState(false);
  if (!access.data?.departments.length) return null;
  return (
    <>
      <button type="button" className={button} onClick={() => setOpen(true)}>
        Documents
      </button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="max-h-[90dvh] max-w-4xl overflow-y-auto">
          <DialogHeader>
            <DialogTitle>Department documents</DialogTitle>
          </DialogHeader>
          <DocumentLibrary scope={scope} />
        </DialogContent>
      </Dialog>
    </>
  );
}
export default function AdminDocumentLibrary() {
  const params = new URLSearchParams(useSearch());
  const kind = params.get("bookingKind");
  return (
    <DocumentLibrary
      scope={{
        bookingKind: kind === "ota" || kind === "package" ? kind : undefined,
        bookingId: params.get("bookingId") ?? undefined,
        customerId: params.get("customerId") ?? undefined,
        paymentId: params.get("paymentId") ?? undefined,
      }}
    />
  );
}

function DocumentLibrary({ scope }: { scope: Scope }) {
  const access = useDocumentLibraryAccess(),
    client = useQueryClient();
  const [departmentId, setDepartmentId] = useState(""),
    [creating, setCreating] = useState(false),
    [busy, setBusy] = useState(false),
    [error, setError] = useState("");
  const departments = access.data?.departments ?? [];
  const department =
    departments.find((row) => row.id === departmentId) ?? departments[0];
  const scoped = !!(scope.bookingId || scope.customerId || scope.paymentId);
  async function create(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setBusy(true);
    setError("");
    const name = new FormData(event.currentTarget).get("name");
    try {
      const result = await write<{ id: string }>("/departments", { name });
      await client.invalidateQueries({ queryKey: ["document-library"] });
      setDepartmentId(result.id);
      setCreating(false);
    } catch (failure) {
      setError((failure as Error).message);
    } finally {
      setBusy(false);
    }
  }
  if (access.isError) return <p role="alert">{access.error.message}</p>;
  if (!access.isSuccess) return <p role="status">Loading document library…</p>;
  return (
    <div className="space-y-4">
      {!scoped && (
        <header className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-3">
            <FolderOpen className="text-indigo-700" />
            <div>
              <h1 className="text-2xl font-bold text-slate-950">
                Document Library
              </h1>
              <p className="text-sm text-slate-600">
                Travel records by department
              </p>
            </div>
          </div>
          {access.data.superAdmin && (
            <button
              className={button}
              onClick={() => {
                setError("");
                setCreating(true);
              }}
            >
              New department
            </button>
          )}
        </header>
      )}
      <div
        className={
          scoped ? "space-y-3" : "grid gap-4 lg:grid-cols-[12rem_minmax(0,1fr)]"
        }
      >
        <nav
          aria-label="Document departments"
          className="flex flex-wrap gap-2 self-start rounded-xl border bg-white p-2 lg:flex-col"
        >
          {departments.map((row) => (
            <button
              key={row.id}
              type="button"
              aria-pressed={department?.id === row.id}
              onClick={() => setDepartmentId(row.id)}
              className="rounded-lg px-3 py-2 text-left text-sm font-semibold text-slate-700 hover:bg-slate-50 aria-pressed:bg-indigo-100 aria-pressed:text-indigo-950"
            >
              {row.name}
            </button>
          ))}
        </nav>
        {department ? (
          <Workspace
            key={access.dataUpdatedAt && department.id + JSON.stringify(scope)}
            department={department}
            scope={scope}
            superAdmin={access.data.superAdmin}
          />
        ) : (
          <p className="rounded-xl border bg-white p-5 text-sm text-slate-600">
            You have no department assignments.
          </p>
        )}
      </div>
      <Dialog open={creating} onOpenChange={setCreating}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>New department</DialogTitle>
          </DialogHeader>
          <form onSubmit={(event) => void create(event)} className="space-y-3">
            <label className="block text-sm">
              Department name
              <input name="name" required maxLength={80} className={field} />
            </label>
            {error && (
              <p role="alert" className="text-rose-900">
                {error}
              </p>
            )}
            <button className={primary} disabled={busy}>
              Create department
            </button>
          </form>
        </DialogContent>
      </Dialog>
    </div>
  );
}

function Workspace({
  department,
  scope,
  superAdmin,
}: {
  department: Department;
  scope: Scope;
  superAdmin: boolean;
}) {
  const { user } = useUser(),
    client = useQueryClient();
  const root = ["document-library", user?.id, department.id];
  const path = "/" + department.id;
  const can = (permission: string) =>
    department.permissions.includes(permission);
  const scoped = !!(scope.bookingId || scope.customerId || scope.paymentId);
  const [view, setView] = useState<keyof typeof views>("folder"),
    [parent, setParent] = useState(""),
    [offset, setOffset] = useState(0);
  const [filters, setFilters] = useState({
    q: "",
    type: "",
    after: "",
    before: "",
    staff: "",
  });
  const [grid, setGrid] = useState(false),
    [selected, setSelected] = useState<string[]>([]),
    [detail, setDetail] = useState<Item>();
  const [dialog, setDialog] = useState<
    "folder" | "rename" | "move" | "metadata" | "share"
  >();
  const [preview, setPreview] = useState<{
    name: string;
    url?: string;
    mime: string;
    text?: string;
  }>();
  const [busy, setBusy] = useState(false),
    [error, setError] = useState(""),
    [message, setMessage] = useState("");
  const browsing = view !== "activity" && view !== "access";
  const canUpload = view === "folder" && can("upload");
  const params = new URLSearchParams({ view, offset: String(offset) });
  Object.entries({
    ...scope,
    ...filters,
    parent: view === "folder" ? parent : "",
  }).forEach(([key, value]) => {
    if (value) params.set(key, value);
  });
  const list = useQuery({
    queryKey: [...root, "items", params.toString()],
    enabled: browsing,
    gcTime: 0,
    queryFn: ({ signal }) =>
      api<Listing>(path + "/items?" + params, { signal }),
  });
  const activity = useQuery({
    queryKey: [...root, "activity", offset],
    enabled: view === "activity" && can("manage"),
    gcTime: 0,
    queryFn: ({ signal }) =>
      api<Activity>(path + "/activity?offset=" + offset, { signal }),
  });
  const history = useQuery({
    queryKey: [...root, "versions", detail?.id],
    enabled:
      detail?.department_id === department.id &&
      detail?.kind === "file" &&
      view !== "trash",
    gcTime: 0,
    queryFn: ({ signal }) =>
      api<{
        versions: Version[];
        shares: { id: string; name: string; download: boolean }[];
      }>(path + "/files/" + detail?.id + "/versions", { signal }),
  });
  const lookups = useQuery({
    queryKey: [...root, "lookups", dialog],
    enabled: dialog === "move" || dialog === "share",
    gcTime: 0,
    queryFn: ({ signal }) =>
      api<{
        departments?: Department[];
        folders?: { id: string; path: string }[];
      }>(path + (dialog === "move" ? "/folders" : "/share-targets"), {
        signal,
      }),
  });
  const uploaders = useQuery({
    queryKey: [...root, "uploaders"],
    enabled: browsing,
    gcTime: 0,
    queryFn: ({ signal }) =>
      api<{ staff: { id: string; name: string }[] }>(path + "/uploaders", {
        signal,
      }),
  });

  useEffect(
    () => () => {
      if (preview?.url) URL.revokeObjectURL(preview.url);
    },
    [preview],
  );
  function reset() {
    setSelected([]);
    setDetail(undefined);
    setOffset(0);
  }
  function openFolder(id: string) {
    reset();
    setView("folder");
    setParent(id);
    setFilters({ q: "", type: "", after: "", before: "", staff: "" });
  }
  async function run(action: () => Promise<void>) {
    setBusy(true);
    setError("");
    setMessage("");
    try {
      await action();
    } catch (failure) {
      setError((failure as Error).message);
    } finally {
      setBusy(false);
    }
  }
  function apply(ids: string[], change: Record<string, unknown>) {
    return run(async () => {
      await write(path + "/operations", { ids, change });
      setDialog(undefined);
      setDetail(undefined);
      setSelected([]);
      await client.invalidateQueries({ queryKey: root });
    });
  }
  function upload(files: File[], item?: Item) {
    if (!files.length || busy) return;
    void run(async () => {
      const failures: string[] = [];
      for (let index = 0; index < files.length; index += 3) {
        const results = await Promise.allSettled(
          files.slice(index, index + 3).map((file) => {
            const body = new FormData();
            body.set("file", file);
            body.set(
              "data",
              JSON.stringify({ parent: parent || null, meta: scope }),
            );
            return api(
              path + (item ? "/files/" + item.id + "/versions" : "/files"),
              { method: "POST", body },
            );
          }),
        );
        results.forEach((result, localIndex) => {
          if (result.status === "rejected")
            failures.push(
              files[index + localIndex].name + " · " + result.reason.message,
            );
        });
      }
      await client.invalidateQueries({ queryKey: root });
      setMessage(files.length - failures.length + " uploaded.");
      setError(failures.join(" "));
    });
  }
  async function getFile(item: Item, version?: number, show = false) {
    const params = new URLSearchParams();
    if (version) params.set("version", String(version));
    if (show) params.set("preview", "1");
    const res = await fetch(
      base + path + "/files/" + item.id + "/content?" + params,
      { cache: "no-store" },
    );
    if (!res.ok)
      throw new Error("This file is unavailable or your access has changed.");
    return res.blob();
  }
  function saveFile(blob: Blob, name: string) {
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = name;
    document.body.append(link);
    link.click();
    link.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 15000);
  }
  async function content(item: Item, version?: number, show = false) {
    const blob = await getFile(item, version, show);
    if (show && blob.type.startsWith("text/")) {
      const text = await blob.slice(0, 100000).text();
      setPreview({
        name: item.name,
        mime: blob.type,
        text: text + (blob.size > 100000 ? "\n… Preview truncated" : ""),
      });
      return;
    }
    if (show) {
      setPreview({
        name: item.name,
        mime: blob.type,
        url: URL.createObjectURL(blob),
      });
      return;
    }
    saveFile(blob, item.name);
  }

  async function downloadArchive(files: Item[]) {
    const maximumBytes = 60 * 1024 * 1024;
    if (
      files.reduce((sum, file) => sum + (file.size_bytes ?? 0), 0) >
      maximumBytes
    )
      throw new Error("Select up to 60 MB per download.");
    const { default: Zip } = await import("jszip");
    const zip = new Zip();
    let total = 0;
    for (const [index, file] of files.entries()) {
      const blob = await getFile(file);
      total += blob.size;
      if (total > maximumBytes)
        throw new Error("Select up to 60 MB per download.");
      zip.file(index + 1 + "-" + file.name, await blob.arrayBuffer());
    }
    saveFile(await zip.generateAsync({ type: "blob" }), "raudah-documents.zip");
  }
  const rows = list.data?.items ?? [];
  const download = (item: Item) =>
    item.kind === "file" &&
    can("download") &&
    view !== "trash" &&
    (view !== "shared" || item.shared_download);
  const owned = detail?.department_id === department.id && view !== "trash";
  const selectedFiles = rows.filter(
    (row) => selected.includes(row.id) && download(row),
  );
  const ids = selected.length ? selected : detail ? [detail.id] : [];
  const failure =
    error ||
    list.error?.message ||
    activity.error?.message ||
    history.error?.message ||
    lookups.error?.message;
  return (
    <section
      aria-label={department.name + " documents"}
      className="min-w-0 space-y-4 rounded-xl border bg-white p-3 sm:p-5"
    >
      <div className="flex flex-wrap justify-between gap-2">
        <div className="flex flex-wrap gap-1" aria-label="Library views">
          {(Object.keys(views) as (keyof typeof views)[])
            .filter(
              (value) =>
                (value !== "trash" || can("delete")) &&
                (!["activity", "access"].includes(value) ||
                  (can("manage") && !scoped)),
            )
            .map((value) => (
              <button
                key={value}
                type="button"
                aria-pressed={view === value}
                onClick={() => {
                  reset();
                  setView(value);
                }}
                className="rounded-lg px-2.5 py-1.5 text-sm text-slate-700 aria-pressed:bg-indigo-50 aria-pressed:font-semibold aria-pressed:text-indigo-900"
              >
                {views[value]}
              </button>
            ))}
        </div>
        {canUpload && (
          <label
            className={primary + " flex cursor-pointer items-center gap-2"}
          >
            <UploadCloud size={17} /> Upload files
            <input
              type="file"
              multiple
              className="sr-only"
              disabled={busy}
              accept=".pdf,.png,.jpg,.jpeg,.txt,.csv"
              onChange={(e) => {
                upload(Array.from(e.currentTarget.files ?? []));
                e.currentTarget.value = "";
              }}
            />
          </label>
        )}
      </div>
      {failure && (
        <p
          role="alert"
          className="rounded-lg bg-rose-50 p-3 text-sm text-rose-900"
        >
          {failure}
        </p>
      )}
      {message && (
        <p role="status" className="text-sm text-emerald-800">
          {message}
        </p>
      )}
      {browsing && (
        <>
          <div className="flex flex-wrap gap-2">
            <label className="relative min-w-44 flex-1">
              <Search
                size={16}
                className="absolute left-3 top-3 text-slate-500"
              />
              <input
                aria-label="Search documents"
                className={field + " pl-9"}
                placeholder="Name, reference, booking or customer"
                value={filters.q}
                onChange={(e) => {
                  reset();
                  setFilters({ ...filters, q: e.target.value });
                }}
              />
            </label>
            <details className="relative">
              <summary className={button + " cursor-pointer list-none"}>
                Filters
              </summary>
              <div className="absolute right-0 z-10 mt-2 w-56 space-y-2 rounded-xl border bg-white p-3 text-sm shadow-lg">
                <label>
                  File type
                  <select
                    className={field}
                    value={filters.type}
                    onChange={(e) => {
                      reset();
                      setFilters({ ...filters, type: e.target.value });
                    }}
                  >
                    <option value="">All types</option>
                    <option value="pdf">PDF</option>
                    <option value="image">Images</option>
                    <option value="document">Documents</option>
                    <option value="folder">Folders</option>
                  </select>
                </label>
                {(["after", "before"] as const).map((key) => (
                  <label className="block" key={key}>
                    {key === "after" ? "Uploaded from" : "Uploaded through"}
                    <input
                      type="date"
                      className={field}
                      value={filters[key]}
                      onChange={(e) => {
                        reset();
                        setFilters({ ...filters, [key]: e.target.value });
                      }}
                    />
                  </label>
                ))}
                <label>
                  Uploaded by
                  <select
                    className={field}
                    value={filters.staff}
                    onChange={(e) => {
                      reset();
                      setFilters({ ...filters, staff: e.target.value });
                    }}
                  >
                    <option value="">All staff</option>
                    {uploaders.data?.staff.map((person) => (
                      <option key={person.id} value={person.id}>
                        {person.name}
                      </option>
                    ))}
                  </select>
                </label>
              </div>
            </details>
            <button
              className={button}
              aria-label={grid ? "List view" : "Grid view"}
              onClick={() => setGrid(!grid)}
            >
              <Grid2X2 size={17} />
            </button>
          </div>
          {view === "folder" && (
            <div className="flex flex-wrap items-center gap-2 text-sm text-indigo-900">
              <button className="font-semibold" onClick={() => openFolder("")}>
                {department.name}
              </button>
              {list.data?.breadcrumbs.map((folder) => (
                <button key={folder.id} onClick={() => openFolder(folder.id)}>
                  / {folder.name}
                </button>
              ))}
              {can("folders") && !scoped && (
                <button
                  className={button + " ml-auto"}
                  disabled={busy}
                  onClick={() => setDialog("folder")}
                >
                  New folder
                </button>
              )}
            </div>
          )}
          {selected.length > 0 && (
            <div className="flex flex-wrap items-center gap-2 rounded-lg bg-indigo-50 p-2 text-sm">
              <span>{selected.length} selected</span>
              <button className={button} onClick={() => setSelected([])}>
                Clear
              </button>
              {selectedFiles.length > 0 && (
                <button
                  className={button}
                  disabled={busy}
                  onClick={() => void run(() => downloadArchive(selectedFiles))}
                >
                  Download ZIP ({selectedFiles.length})
                </button>
              )}
              {view !== "shared" && view !== "trash" && can("edit") && (
                <button
                  className={button}
                  disabled={busy}
                  onClick={() => setDialog("move")}
                >
                  Move selected
                </button>
              )}
              {view !== "shared" && can("delete") && (
                <button
                  className={button}
                  disabled={busy}
                  onClick={() => {
                    if (
                      view === "trash" ||
                      window.confirm(
                        "Move the selected items to the recycle bin?",
                      )
                    )
                      void apply(selected, {
                        action: view === "trash" ? "restore" : "delete",
                      });
                  }}
                >
                  {view === "trash" ? "Restore selected" : "Recycle selected"}
                </button>
              )}
            </div>
          )}
          <div
            onDragOver={(e) => {
              if (canUpload && e.dataTransfer.types.includes("Files"))
                e.preventDefault();
            }}
            onDrop={(e) => {
              if (canUpload && e.dataTransfer.files.length) {
                e.preventDefault();
                upload(Array.from(e.dataTransfer.files));
              }
            }}
          >
            {list.isPending && (
              <p role="status" className="p-5 text-sm">
                Loading documents…
              </p>
            )}
            {list.isSuccess && !rows.length && (
              <p className="rounded-xl border border-dashed p-8 text-center text-sm text-slate-600">
                {canUpload
                  ? "No documents here. Choose files or drop them in this area."
                  : "No matching documents."}
              </p>
            )}
            <ul
              className={
                grid
                  ? "grid gap-2 sm:grid-cols-2"
                  : "divide-y rounded-lg border empty:hidden"
              }
            >
              {rows.map((item) => (
                <li
                  key={item.id}
                  className={
                    (grid ? "rounded-lg border " : "") +
                    "flex min-w-0 items-center gap-2 p-3"
                  }
                >
                  <input
                    type="checkbox"
                    aria-label={"Select " + item.name}
                    checked={selected.includes(item.id)}
                    disabled={
                      !selected.includes(item.id) && selected.length >= 50
                    }
                    onChange={(e) =>
                      setSelected(
                        e.target.checked
                          ? [...selected, item.id]
                          : selected.filter((id) => id !== item.id),
                      )
                    }
                  />
                  <button
                    className="flex min-w-0 flex-1 items-center gap-2 text-left"
                    onClick={() => {
                      if (item.kind === "folder" && view !== "trash")
                        openFolder(item.id);
                      else {
                        setSelected([]);
                        setDetail(item);
                      }
                    }}
                  >
                    {item.kind === "folder" ? (
                      <Folder size={19} className="shrink-0 text-amber-600" />
                    ) : (
                      <FileText
                        size={19}
                        className="shrink-0 text-indigo-700"
                      />
                    )}
                    <span className="min-w-0 break-words text-sm font-semibold">
                      {item.name}
                      {item.starred && <span aria-label="Starred"> ★</span>}
                      <span className="block text-xs font-normal text-slate-600">
                        {[
                          item.category,
                          item.reference,
                          item.customer_name,
                          item.size_bytes && formatBytes(item.size_bytes),
                          view === "shared" && item.department_name,
                        ]
                          .filter(Boolean)
                          .join(" · ")}
                      </span>
                    </span>
                  </button>
                  {item.kind === "folder" && view !== "trash" && (
                    <button
                      className={button}
                      onClick={() => {
                        setSelected([]);
                        setDetail(item);
                      }}
                    >
                      Details
                    </button>
                  )}
                </li>
              ))}
            </ul>
          </div>
        </>
      )}
      {view === "activity" && activity.data && (
        <>
          <div className="grid grid-cols-2 gap-2 md:grid-cols-4">
            {Object.entries({
              Files: activity.data.usage.files,
              Versions: activity.data.usage.versions,
              Storage: formatBytes(activity.data.usage.bytes),
              "Recycle bin": formatBytes(activity.data.usage.trash_bytes),
            }).map(([label, value]) => (
              <div key={label} className="rounded-lg bg-slate-50 p-3">
                <p className="text-xs text-slate-600">{label}</p>
                <strong>{value}</strong>
              </div>
            ))}
          </div>
          <ol className="divide-y">
            {activity.data.events.map((event) => (
              <li key={event.id} className="py-2 text-sm">
                <strong className="capitalize">
                  {event.action.replaceAll("_", " ")}
                </strong>
                {event.name && " · " + event.name}
                <p className="text-slate-600">
                  {event.actor_name || "Former staff member"} ·{" "}
                  {stamp(event.created_at)}
                </p>
              </li>
            ))}
          </ol>
        </>
      )}
      {view === "access" && can("manage") && (
        <MemberAccess department={department} superAdmin={superAdmin} />
      )}
      {(offset > 0 ||
        (browsing
          ? list.data?.hasMore
          : view === "activity" && activity.data?.hasMore)) && (
        <div className="flex gap-2">
          <button
            className={button}
            disabled={!offset}
            onClick={() => {
              setDetail(undefined);
              setSelected([]);
              setOffset(offset - 60);
            }}
          >
            <ArrowLeft size={16} />
          </button>
          <button
            className={button}
            disabled={!(browsing ? list.data?.hasMore : activity.data?.hasMore)}
            onClick={() => {
              setDetail(undefined);
              setSelected([]);
              setOffset(offset + 60);
            }}
          >
            Next
          </button>
        </div>
      )}
      {detail && (
        <aside className="space-y-3 rounded-xl border bg-slate-50 p-4">
          <div className="flex items-start justify-between gap-2">
            <h2 className="min-w-0 break-words font-bold">{detail.name}</h2>
            <button className={button} onClick={() => setDetail(undefined)}>
              Close
            </button>
          </div>
          <p className="text-sm text-slate-600">
            {[
              detail.uploader_name,
              detail.category,
              detail.reference,
              detail.passenger,
              detail.payment_id,
            ]
              .filter(Boolean)
              .join(" · ")}
          </p>
          {detail.notes && (
            <p className="whitespace-pre-wrap break-words text-sm">
              {detail.notes}
            </p>
          )}
          {detail.tags.length > 0 && (
            <p className="text-sm text-indigo-900">{detail.tags.join(" · ")}</p>
          )}
          <div className="flex flex-wrap gap-2">
            {download(detail) && (
              <button
                className={button}
                disabled={busy}
                onClick={() => void run(() => content(detail, undefined, true))}
              >
                Preview
              </button>
            )}
            {download(detail) && (
              <button
                className={button}
                disabled={busy}
                onClick={() => void run(() => content(detail))}
              >
                Download
              </button>
            )}
            {owned && (
              <>
                <button
                  className={button}
                  disabled={busy}
                  onClick={() =>
                    void apply([detail.id], {
                      action: detail.starred ? "unstar" : "star",
                    })
                  }
                >
                  {detail.starred ? "Unstar" : "Star"}
                </button>
                {can("edit") && (
                  <>
                    <button
                      className={button}
                      disabled={busy}
                      onClick={() => setDialog("rename")}
                    >
                      Rename
                    </button>
                    <button
                      className={button}
                      disabled={busy}
                      onClick={() => setDialog("move")}
                    >
                      Move
                    </button>
                    {detail.kind === "file" && (
                      <button
                        className={button}
                        disabled={busy}
                        onClick={() => setDialog("metadata")}
                      >
                        Edit details
                      </button>
                    )}
                  </>
                )}
                {can("share") && detail.kind === "file" && (
                  <button
                    className={button}
                    disabled={busy}
                    onClick={() => setDialog("share")}
                  >
                    Share
                  </button>
                )}
              </>
            )}
            {detail.department_id === department.id &&
              can("delete") &&
              !detail.purge_started_at && (
                <button
                  className={button}
                  disabled={busy}
                  onClick={() => {
                    if (
                      view === "trash" ||
                      window.confirm("Move this item to the recycle bin?")
                    )
                      void apply([detail.id], {
                        action: view === "trash" ? "restore" : "delete",
                      });
                  }}
                >
                  {view === "trash" ? "Restore" : "Recycle"}
                </button>
              )}
            {view === "trash" &&
              superAdmin &&
              detail.deleted_at &&
              Date.now() - Date.parse(detail.deleted_at) >= 30 * 86400000 && (
                <button
                  type="button"
                  className={button + " text-rose-800"}
                  disabled={busy}
                  onClick={() => {
                    if (
                      !window.confirm(
                        "Permanently delete this item and every version?",
                      )
                    )
                      return;
                    void run(async () => {
                      await api(path + "/items/" + detail.id, {
                        method: "DELETE",
                      });
                      setDetail(undefined);
                      await client.invalidateQueries({ queryKey: root });
                    });
                  }}
                >
                  {detail.purge_started_at
                    ? "Retry permanent deletion"
                    : "Delete permanently"}
                </button>
              )}
          </div>
          {history.data && (
            <>
              <div className="flex flex-wrap justify-between gap-2">
                <h3 className="font-semibold">Version history</h3>
                {can("upload") && can("edit") && (
                  <label className={button + " cursor-pointer"}>
                    Upload a version
                    <input
                      type="file"
                      className="sr-only"
                      disabled={busy}
                      accept=".pdf,.png,.jpg,.jpeg,.txt,.csv"
                      onChange={(e) => {
                        upload(Array.from(e.currentTarget.files ?? []), detail);
                        e.currentTarget.value = "";
                      }}
                    />
                  </label>
                )}
              </div>
              {history.data.versions.map((entry) => (
                <div
                  key={entry.version}
                  className="flex flex-wrap items-center gap-2 text-sm"
                >
                  <span className="mr-auto">
                    Version {entry.version} · {stamp(entry.created_at)} ·{" "}
                    {formatBytes(entry.size_bytes)}
                    {entry.uploader_name && " · " + entry.uploader_name}
                  </span>
                  {download(detail) && (
                    <button
                      className={button}
                      disabled={busy}
                      onClick={() =>
                        void run(() => content(detail, entry.version, true))
                      }
                    >
                      Preview
                    </button>
                  )}
                  {download(detail) && (
                    <button
                      className={button}
                      disabled={busy}
                      onClick={() =>
                        void run(() => content(detail, entry.version))
                      }
                    >
                      Download
                    </button>
                  )}
                </div>
              ))}
              {history.data.shares.map((share) => (
                <p
                  key={share.id}
                  className="flex flex-wrap items-center gap-2 text-sm"
                >
                  Shared with {share.name}
                  {can("share") && (
                    <button
                      className={button}
                      disabled={busy}
                      onClick={() =>
                        void apply([detail.id], {
                          action: "unshare",
                          target: share.id,
                        })
                      }
                    >
                      Revoke
                    </button>
                  )}
                </p>
              ))}
            </>
          )}
        </aside>
      )}
      <Dialog
        open={!!dialog}
        onOpenChange={(open) => {
          if (!open) setDialog(undefined);
        }}
      >
        <DialogContent className="max-h-[90dvh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle>
              {
                {
                  folder: "New folder",
                  rename: "Rename item",
                  move: "Move items",
                  metadata: "Edit document details",
                  share: "Share document",
                }[dialog ?? "folder"]
              }
            </DialogTitle>
          </DialogHeader>
          <form
            className="space-y-3"
            onSubmit={(event) => {
              event.preventDefault();
              const data = new FormData(event.currentTarget);
              const value = (key: string) => String(data.get(key) ?? "");
              if (dialog === "folder")
                void run(async () => {
                  await write(path + "/folders", {
                    name: value("name"),
                    parent: parent || null,
                  });
                  setDialog(undefined);
                  await client.invalidateQueries({ queryKey: root });
                });
              if (dialog === "rename")
                void apply(ids, { action: "rename", name: value("name") });
              if (dialog === "move")
                void apply(ids, {
                  action: "move",
                  parent: value("parent") || null,
                });
              if (dialog === "share")
                void apply(ids, {
                  action: "share",
                  target: value("target"),
                  download: data.has("download"),
                });
              if (dialog === "metadata")
                void apply(ids, {
                  action: "metadata",
                  meta: {
                    category: value("category"),
                    notes: value("notes"),
                    tags: value("tags")
                      .split(",")
                      .map((tag) => tag.trim())
                      .filter(Boolean),
                    bookingKind: value("bookingKind") || null,
                    bookingId: value("bookingId") || null,
                    customerId: value("customerId") || null,
                    paymentId: value("paymentId") || null,
                    passenger: value("passenger") || null,
                  },
                });
            }}
          >
            {(dialog === "folder" || dialog === "rename") && (
              <label className="block text-sm">
                Name
                <input
                  name="name"
                  className={field}
                  required
                  maxLength={180}
                  defaultValue={dialog === "rename" ? detail?.name : ""}
                />
              </label>
            )}
            {dialog === "move" && (
              <label className="block text-sm">
                Destination
                <select name="parent" className={field}>
                  <option value="">Department root</option>
                  {lookups.data?.folders
                    ?.filter((folder) => !ids.includes(folder.id))
                    .map((folder) => (
                      <option key={folder.id} value={folder.id}>
                        {folder.path}
                      </option>
                    ))}
                </select>
              </label>
            )}
            {dialog === "share" && (
              <>
                <label className="block text-sm">
                  Receiving department
                  <select name="target" required className={field}>
                    <option value="">Choose department</option>
                    {lookups.data?.departments?.map((row) => (
                      <option key={row.id} value={row.id}>
                        {row.name}
                      </option>
                    ))}
                  </select>
                </label>
                {can("download") && (
                  <label className="flex items-center gap-2 text-sm">
                    <input type="checkbox" name="download" /> Allow previews and
                    downloads by staff with permission
                  </label>
                )}
              </>
            )}
            {dialog === "metadata" && (
              <>
                <label className="block text-sm">
                  Category
                  <input
                    name="category"
                    className={field}
                    maxLength={80}
                    defaultValue={detail?.category}
                  />
                </label>
                <label className="block text-sm">
                  Tags (comma separated)
                  <input
                    name="tags"
                    className={field}
                    defaultValue={detail?.tags.join(", ")}
                  />
                </label>
                <label className="block text-sm">
                  Notes
                  <textarea
                    name="notes"
                    className={field}
                    maxLength={3000}
                    defaultValue={detail?.notes}
                  />
                </label>
                <label className="block text-sm">
                  Booking type
                  <select
                    name="bookingKind"
                    className={field}
                    defaultValue={detail?.booking_kind ?? ""}
                  >
                    <option value="">None</option>
                    <option value="package">Package</option>
                    <option value="ota">Flight or hotel</option>
                  </select>
                </label>
                <div className="grid gap-2 sm:grid-cols-2">
                  {Object.entries({
                    bookingId: ["Booking ID", detail?.booking_id],
                    customerId: ["Customer profile ID", detail?.customer_id],
                    paymentId: [
                      "Payment ID or OTA payment reference",
                      detail?.payment_id,
                    ],
                    passenger: ["Passenger name", detail?.passenger],
                  }).map(([key, [label, value]]) => (
                    <label key={key} className="block text-sm">
                      {label}
                      <input
                        name={key}
                        className={field}
                        maxLength={key === "passenger" ? 180 : 120}
                        defaultValue={value ?? ""}
                      />
                    </label>
                  ))}
                </div>
              </>
            )}
            {failure && (
              <p role="alert" className="text-sm text-rose-900">
                {failure}
              </p>
            )}
            <button
              className={primary}
              disabled={
                busy ||
                ((dialog === "move" || dialog === "share") &&
                  !lookups.isSuccess)
              }
            >
              Save
            </button>
          </form>
        </DialogContent>
      </Dialog>
      <Dialog
        open={!!preview}
        onOpenChange={(open) => {
          if (!open) setPreview(undefined);
        }}
      >
        <DialogContent className="max-w-4xl">
          <DialogHeader>
            <DialogTitle className="break-words">{preview?.name}</DialogTitle>
          </DialogHeader>
          {preview &&
            (preview.text !== undefined ? (
              <pre className="max-h-[65dvh] overflow-auto whitespace-pre-wrap break-all rounded-lg bg-slate-50 p-3 text-sm">
                {preview.text}
              </pre>
            ) : preview.mime.startsWith("image/") ? (
              <img
                src={preview.url}
                alt={preview.name}
                className="mx-auto max-h-[65dvh] max-w-full object-contain"
              />
            ) : (
              preview.url && (
                <Suspense fallback={<p role="status">Opening PDF…</p>}>
                  <DocumentPdfPreview key={preview.url} url={preview.url} />
                </Suspense>
              )
            ))}
        </DialogContent>
      </Dialog>
    </section>
  );
}

function MemberAccess({
  department,
  superAdmin,
}: {
  department: Department;
  superAdmin: boolean;
}) {
  const { user } = useUser(),
    client = useQueryClient();
  const key = ["document-library", user?.id, department.id, "members"];
  const path = "/" + department.id + "/members";
  const members = useQuery({
    queryKey: key,
    gcTime: 0,
    queryFn: ({ signal }) => api<{ members: Member[] }>(path, { signal }),
  });
  const [person, setPerson] = useState(""),
    [draft, setDraft] = useState<string[]>([]),
    [status, setStatus] = useState(""),
    [busy, setBusy] = useState(false);
  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setStatus("");
    setBusy(true);
    try {
      await write(path + "/" + person, { permissions: draft }, "PUT");
      await client.invalidateQueries({ queryKey: key });
      setStatus("Permissions saved.");
    } catch (failure) {
      setStatus((failure as Error).message);
    } finally {
      setBusy(false);
    }
  }
  if (members.isError) return <p role="alert">{members.error.message}</p>;
  return (
    <form className="space-y-3" onSubmit={(event) => void save(event)}>
      <label className="block text-sm font-medium">
        Staff member
        <select
          value={person}
          required
          className={field}
          onChange={(event) => {
            const id = event.target.value;
            setPerson(id);
            setStatus("");
            setDraft(
              members.data?.members.find((row) => row.id === id)?.permissions ??
                [],
            );
          }}
        >
          <option value="">Choose staff member</option>
          {members.data?.members.map((row) => (
            <option key={row.id} value={row.id}>
              {row.full_name} · {row.email}
            </option>
          ))}
        </select>
      </label>
      {!!person && (
        <>
          <fieldset className="grid gap-2 sm:grid-cols-2">
            <legend className="mb-2 font-semibold">
              Department permissions
            </legend>
            {Object.entries(permissions)
              .filter(
                ([id]) =>
                  superAdmin ||
                  (id !== "manage" && department.permissions.includes(id)),
              )
              .map(([id, label]) => (
                <label key={id} className="flex items-center gap-2 text-sm">
                  <input
                    type="checkbox"
                    checked={draft.includes(id)}
                    onChange={(e) =>
                      setDraft(
                        e.target.checked
                          ? [...draft, id]
                          : draft.filter((value) => value !== id),
                      )
                    }
                  />
                  {label}
                </label>
              ))}
          </fieldset>
          <button className={primary} disabled={busy}>
            Save permissions
          </button>
        </>
      )}
      {status && (
        <p role="status" className="text-sm">
          {status}
        </p>
      )}
    </form>
  );
}
