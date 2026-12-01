import {
  lazy,
  Suspense,
  useEffect,
  useRef,
  useState,
  type FormEvent,
} from "react";
import { useUser } from "@clerk/react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useSearch } from "wouter";
import {
  ArrowLeft,
  FileText,
  FolderOpen,
  Grid2X2,
  Info,
  List,
  Plus,
  Search,
  UploadCloud,
  X,
} from "lucide-react";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuTrigger,
} from "@/components/ui/context-menu";
import DocumentUploadQueue, {
  sendDocument,
  type DocumentUpload,
} from "./DocumentUploadQueue";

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
  parent_id?: string;
  parent_name?: string;
  updated_at?: string;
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
type FolderSummary = {
  name: string;
  files: number;
  folders: number;
  bytes: string;
  items: {
    id: string;
    name: string;
    kind: "file" | "folder";
    size_bytes: number | null;
  }[];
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
function formatBytes(value: string | number) {
  const bytes = Number(value);
  const units = ["B", "KB", "MB", "GB", "TB"];
  const unit =
    bytes > 0
      ? Math.min(units.length - 1, Math.floor(Math.log(bytes) / Math.log(1024)))
      : 0;
  return (
    new Intl.NumberFormat("en-NG", { maximumFractionDigits: 1 }).format(
      bytes / 1024 ** unit,
    ) +
    " " +
    units[unit]
  );
}
const stamp = (value: string) => new Date(value).toLocaleString("en-NG");
const shortDate = new Intl.DateTimeFormat("en-NG", { dateStyle: "medium" });
const emptyFilters = { q: "", type: "", after: "", before: "", staff: "" };
const sortChoices = {
  auto: "Default",
  name: "Name A–Z",
  newest: "Newest uploads",
  updated: "Last modified",
  size: "Largest first",
};
const maxSelection = 50;
const layouts = {
  list: "List",
  details: "Details",
  small: "Small icons",
  medium: "Medium icons",
  large: "Large icons",
};
type LibraryLayout = keyof typeof layouts;
const iconViews = {
  small: {
    columns: "grid-cols-2 sm:grid-cols-4 xl:grid-cols-6",
    icon: "size-9",
    box: "min-h-24",
  },
  medium: {
    columns: "grid-cols-2 sm:grid-cols-3 xl:grid-cols-4",
    icon: "size-14",
    box: "min-h-32",
  },
  large: {
    columns: "grid-cols-1 min-[400px]:grid-cols-2 xl:grid-cols-3",
    icon: "size-20",
    box: "min-h-40",
  },
};
const uploadCategories = [
  "Receipt",
  "Visa document",
  "Flight ticket",
  "Hotel voucher",
  "Passport",
  "Invoice",
  "Booking confirmation",
  "Office document",
  "Other",
];

function attachmentName(header: string | null, fallback: string) {
  const encoded = /(?:^|;)\s*filename\*=UTF-8''([^;]+)/i.exec(
    header ?? "",
  )?.[1];
  if (encoded) {
    try {
      return decodeURIComponent(encoded.trim());
    } catch {
      /* Use the regular filename parameter if decoding fails. */
    }
  }
  const plain = /(?:^|;)\s*filename="((?:[^"\\]|\\.)*)"/i.exec(
    header ?? "",
  )?.[1];
  return plain?.replace(/\\(.)/g, "$1") || fallback;
}

function useLibraryLayout(userId?: string) {
  const key = userId ? `document-library-layout:${userId}` : undefined;
  const [layout, setLayout] = useState<LibraryLayout>(() => {
    try {
      const saved = key ? localStorage.getItem(key) : null;
      if (saved === "grid") return "medium";
      return saved && Object.hasOwn(layouts, saved)
        ? (saved as LibraryLayout)
        : "details";
    } catch {
      return "details";
    }
  });
  function changeLayout(value: LibraryLayout) {
    setLayout(value);
    try {
      if (key) localStorage.setItem(key, value);
    } catch {
      /* The layout still works with storage disabled. */
    }
  }
  return [layout, changeLayout] as const;
}

function FolderArtwork({ className = "size-10" }: { className?: string }) {
  return (
    <span
      aria-hidden="true"
      className={`relative inline-block shrink-0 ${className}`}
    >
      <span className="absolute left-[9%] top-[14%] h-[30%] w-[43%] rounded-t-[25%] bg-gradient-to-b from-amber-300 to-amber-500" />
      <span className="absolute inset-x-[9%] top-[26%] bottom-[13%] rounded-[16%] bg-gradient-to-b from-amber-400 to-orange-600" />
      <span className="absolute left-[17%] top-[27%] h-[24%] w-[61%] -rotate-3 rounded-[18%] bg-amber-50" />
      <span className="absolute inset-x-[7%] top-[37%] bottom-[12%] -skew-x-6 rounded-[17%] border border-amber-500/40 bg-gradient-to-b from-amber-200 via-amber-300 to-amber-500 shadow-sm" />
      <span className="absolute left-[19%] top-[47%] h-px w-[60%] bg-amber-50/80" />
    </span>
  );
}

const folderPageSize = 25;

function FolderInfo({
  folder,
  department,
  close,
  openFolder,
  manage,
}: {
  folder: Pick<Item, "id" | "name">;
  department: Department;
  close: () => void;
  openFolder: (id: string) => void;
  manage: () => void;
}) {
  const { user } = useUser();
  const [offset, setOffset] = useState(0);
  const details = useQuery({
    queryKey: [
      "document-library",
      user?.id,
      department.id,
      "folder-info",
      folder.id,
      offset,
    ],
    gcTime: 0,
    queryFn: ({ signal }) =>
      api<FolderSummary>(
        `/${department.id}/folders/${folder.id}/info?offset=${offset}`,
        { signal },
      ),
  });

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) close();
      }}
    >
      <DialogContent className="max-h-[90dvh] max-w-lg overflow-y-auto rounded-2xl">
        <DialogHeader>
          <div className="flex items-center gap-3 pr-6">
            <FolderArtwork className="size-14" />
            <div className="min-w-0">
              <DialogTitle className="break-words text-lg">
                {details.data?.name ?? folder.name}
              </DialogTitle>
              <DialogDescription>
                {department.name} · Folder information
              </DialogDescription>
            </div>
          </div>
        </DialogHeader>
        {details.isPending && (
          <p role="status" className="text-sm text-slate-600">
            Loading folder information…
          </p>
        )}
        {details.isError && (
          <p role="alert" className="text-sm text-rose-900">
            {details.error.message}
          </p>
        )}
        {details.data && (
          <>
            <dl className="grid grid-cols-3 gap-2">
              {[
                ["Files", details.data.files],
                ["Subfolders", details.data.folders],
                ["Total size", formatBytes(details.data.bytes)],
              ].map(([label, value]) => (
                <div
                  key={label}
                  className="min-w-0 rounded-xl border border-indigo-100 bg-indigo-50/65 p-2.5 sm:p-3"
                >
                  <dt className="text-xs text-slate-600">{label}</dt>
                  <dd className="mt-1 break-words text-lg font-bold tabular-nums text-indigo-950">
                    {value}
                  </dd>
                </div>
              ))}
            </dl>
            <p className="text-xs text-slate-600">
              Counts include nested folders. Size uses the current version of
              each file.
            </p>
            <div className="space-y-2">
              <h3 className="text-sm font-semibold text-slate-900">
                Folder contents
              </h3>
              {details.data.items.length ? (
                <ul className="max-h-56 divide-y overflow-auto rounded-xl border border-slate-200">
                  {details.data.items.map((item) => (
                    <li
                      key={item.id}
                      className="flex min-w-0 items-center gap-2 px-3 py-2 text-sm"
                    >
                      {item.kind === "folder" ? (
                        <FolderArtwork className="size-7" />
                      ) : (
                        <FileText
                          size={17}
                          className="shrink-0 text-indigo-600"
                          aria-hidden="true"
                        />
                      )}
                      {item.kind === "folder" ? (
                        <button
                          type="button"
                          className="min-w-0 flex-1 break-words text-left font-medium text-indigo-900 hover:underline"
                          onClick={() => openFolder(item.id)}
                        >
                          {item.name}
                        </button>
                      ) : (
                        <span className="min-w-0 flex-1 break-words font-medium text-slate-900">
                          {item.name}
                        </span>
                      )}
                      {item.size_bytes !== null && (
                        <span className="shrink-0 text-xs tabular-nums text-slate-600">
                          {formatBytes(item.size_bytes)}
                        </span>
                      )}
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="rounded-xl border border-dashed p-4 text-sm text-slate-600">
                  {offset ? "No items on this page." : "This folder is empty."}
                </p>
              )}
              {(offset > 0 || details.data.hasMore) && (
                <div className="flex justify-between gap-2">
                  <button
                    type="button"
                    className={button}
                    disabled={!offset}
                    onClick={() => setOffset(offset - folderPageSize)}
                  >
                    Previous
                  </button>
                  <button
                    type="button"
                    className={button}
                    disabled={!details.data.hasMore}
                    onClick={() => setOffset(offset + folderPageSize)}
                  >
                    Next
                  </button>
                </div>
              )}
            </div>
            <div className="flex flex-wrap gap-2">
              <button
                type="button"
                className={primary + " inline-flex w-fit items-center gap-2"}
                onClick={() => openFolder(folder.id)}
              >
                <FolderOpen size={16} aria-hidden="true" /> Open folder
              </button>
              <button type="button" className={button} onClick={manage}>
                Folder actions
              </button>
            </div>
          </>
        )}
      </DialogContent>
    </Dialog>
  );
}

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
  const { user } = useUser();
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
        <header className="flex flex-wrap items-center justify-between gap-4 rounded-2xl bg-gradient-to-br from-[#171942] via-[#242866] to-[#3c408e] px-5 py-6 text-white shadow-md sm:px-8 sm:py-8">
          <div className="flex items-center gap-4">
            <span className="grid size-16 shrink-0 place-items-center rounded-2xl border border-white/20 bg-white/10">
              <FolderArtwork className="size-12" />
            </span>
            <div>
              <h1 className="text-2xl font-bold tracking-tight text-white sm:text-3xl">
                Document Library
              </h1>
              <p className="mt-1 text-sm text-indigo-100">
                Travel records by department
              </p>
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <a
              className={button + " inline-flex items-center gap-2 border-white/30"}
              href="/FlyRaudah-Document-Library-Cheat-Sheet.pdf"
              download
            >
              <FileText size={16} aria-hidden="true" /> Download staff guide
            </a>
            {access.data.superAdmin && (
              <button
                className={button + " inline-flex items-center gap-2 border-white/30"}
                onClick={() => {
                  setError("");
                  setCreating(true);
                }}
              >
                <Plus size={16} aria-hidden="true" /> New department
              </button>
            )}
          </div>
        </header>
      )}
      <div
        className={
          scoped ? "space-y-3" : "grid gap-4 lg:grid-cols-[13rem_minmax(0,1fr)]"
        }
      >
        <nav
          aria-label="Document departments"
          className="flex flex-wrap gap-2 self-start rounded-2xl border border-slate-200 bg-slate-50/90 p-2 lg:flex-col lg:p-3"
        >
          {departments.map((row) => (
            <button
              key={row.id}
              type="button"
              aria-pressed={department?.id === row.id}
              onClick={() => setDepartmentId(row.id)}
              className="flex items-center gap-2 rounded-xl border border-transparent px-2 py-1.5 text-left text-sm font-semibold text-slate-700 hover:bg-white aria-pressed:border-indigo-200 aria-pressed:bg-white aria-pressed:text-indigo-950 aria-pressed:shadow-sm"
            >
              <FolderArtwork className="size-7" /> {row.name}
            </button>
          ))}
        </nav>
        {department ? (
          <Workspace
            key={`${user?.id}:${department.id}:${JSON.stringify(scope)}`}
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
  const [filters, setFilters] = useState(emptyFilters);
  const [search, setSearch] = useState("");
  const [sort, setSort] = useState<keyof typeof sortChoices>("auto");
  const [layout, setLayout] = useLibraryLayout(user?.id);
  const columns = layout === "details";
  const icons =
    layout === "list" || layout === "details" ? undefined : iconViews[layout];
  const [selected, setSelected] = useState<string[]>([]),
    [detail, setDetail] = useState<Item>();
  const [folderInfo, setFolderInfo] = useState<Item>();
  const [pendingUpload, setPendingUpload] = useState<{
    files: File[];
    parent: string;
    destination: string;
  }>();
  const [uploadError, setUploadError] = useState("");
  const [transfers, setTransfers] = useState<DocumentUpload[]>([]);
  const operationInProgress = useRef(false);
  const detailPanel = useRef<HTMLElement>(null);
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
  const params = new URLSearchParams({ view, offset: String(offset), sort });
  Object.entries({
    ...scope,
    ...filters,
    q: search,
    parent: view === "folder" ? parent : "",
  }).forEach(([key, value]) => {
    if (value) params.set(key, value);
  });
  const list = useQuery({
    queryKey: [...root, "items", params.toString()],
    enabled: browsing && filters.q.trim() === search,
    gcTime: 0,
    queryFn: ({ signal }) =>
      api<Listing>(path + "/items?" + params, { signal }),
  });
  useEffect(() => {
    const next = filters.q.trim();
    if (!next) {
      setSearch("");
      return;
    }
    const timer = window.setTimeout(() => setSearch(next), 250);
    return () => window.clearTimeout(timer);
  }, [filters.q]);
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
  useEffect(() => {
    if (detail) detailPanel.current?.scrollIntoView?.({ block: "nearest" });
  }, [detail]);
  function reset() {
    setSelected([]);
    setDetail(undefined);
    setFolderInfo(undefined);
    setOffset(0);
  }
  function openFolder(id: string) {
    reset();
    setView("folder");
    setParent(id);
    setFilters(emptyFilters);
    setSearch("");
  }
  function updateFilter(key: keyof typeof emptyFilters, value: string) {
    reset();
    setFilters((current) => ({ ...current, [key]: value }));
  }
  async function run(action: () => Promise<void>) {
    if (operationInProgress.current) return;
    operationInProgress.current = true;
    setBusy(true);
    setError("");
    setMessage("");
    try {
      await action();
    } catch (failure) {
      setError((failure as Error).message);
    } finally {
      operationInProgress.current = false;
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
  function prepareUpload(files: File[]) {
    if (!files.length || operationInProgress.current) return;
    setUploadError("");
    setPendingUpload({
      files,
      parent,
      destination: list.data?.breadcrumbs.at(-1)?.name ?? department.name,
    });
  }
  function upload(
    files: File[],
    item?: Item,
    options?: { parent: string; category: string; tags: string[] },
  ) {
    if (!files.length || busy) return;
    void run(async () => {
      setTransfers(files.map((file) => ({ name: file.name, state: "queued" })));
      const update = (
        index: number,
        progress: Omit<DocumentUpload, "name">,
      ) => {
        setTransfers((current) =>
          current.map((file, i) =>
            i === index ? { name: file.name, ...progress } : file,
          ),
        );
      };
      for (let index = 0; index < files.length; index += 3) {
        await Promise.all(
          files.slice(index, index + 3).map(async (file, localIndex) => {
            const position = index + localIndex;
            const body = new FormData();
            body.set("file", file);
            body.set(
              "data",
              JSON.stringify({
                parent: (options?.parent ?? parent) || null,
                meta: {
                  ...scope,
                  category: options?.category,
                  tags: options?.tags,
                },
              }),
            );
            update(position, { state: "uploading" });
            try {
              await sendDocument(
                base +
                  path +
                  (item ? "/files/" + item.id + "/versions" : "/files"),
                body,
                (progress) => update(position, progress),
              );
              update(position, { state: "done", percent: 100 });
            } catch (error) {
              update(position, {
                state: "failed",
                error:
                  error instanceof Error ? error.message : "Upload failed.",
              });
            }
          }),
        );
      }
      await client.invalidateQueries({ queryKey: root });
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
    return {
      blob: await res.blob(),
      name: attachmentName(res.headers.get("content-disposition"), item.name),
    };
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
    const { blob, name } = await getFile(item, version, show);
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
    saveFile(blob, name);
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
      const { blob, name } = await getFile(file);
      total += blob.size;
      if (total > maximumBytes)
        throw new Error("Select up to 60 MB per download.");
      zip.file(index + 1 + "-" + name, await blob.arrayBuffer());
    }
    saveFile(await zip.generateAsync({ type: "blob" }), "raudah-documents.zip");
  }
  const searchPending = filters.q.trim() !== search;
  const rows = searchPending ? [] : (list.data?.items ?? []);
  const visibleSelection = selected.filter((id) =>
    rows.some((row) => row.id === id),
  );
  const filtered = Object.values(filters).some((value) => value.trim());
  const pageSelection = rows.slice(0, maxSelection).map((row) => row.id);
  const pageSelected =
    pageSelection.length > 0 &&
    pageSelection.every((id) => visibleSelection.includes(id));
  const download = (item: Item) =>
    item.kind === "file" &&
    can("download") &&
    view !== "trash" &&
    (view !== "shared" || item.shared_download);
  const owned = detail?.department_id === department.id && view !== "trash";
  const selectedFiles = rows.filter(
    (row) => visibleSelection.includes(row.id) && download(row),
  );
  const ids = detail ? [detail.id] : visibleSelection;
  const failure =
    error ||
    list.error?.message ||
    activity.error?.message ||
    history.error?.message ||
    lookups.error?.message;
  return (
    <section
      aria-label={department.name + " documents"}
      className="min-w-0 space-y-4 rounded-2xl border border-slate-200 bg-white p-3 shadow-sm sm:p-5"
    >
      <div className="flex flex-wrap justify-between gap-2">
        <div
          className="flex flex-wrap gap-1 rounded-xl bg-slate-100 p-1"
          aria-label="Library views"
        >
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
                className="rounded-lg px-2.5 py-1.5 text-sm font-medium text-slate-700 hover:text-indigo-950 aria-pressed:bg-white aria-pressed:font-semibold aria-pressed:text-indigo-900 aria-pressed:shadow-sm"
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
                prepareUpload(Array.from(e.currentTarget.files ?? []));
                e.currentTarget.value = "";
              }}
            />
          </label>
        )}
      </div>
      <DocumentUploadQueue files={transfers} dismiss={() => setTransfers([])} />
      <Dialog
        open={!!pendingUpload}
        onOpenChange={(open) => {
          if (!open) setPendingUpload(undefined);
        }}
      >
        <DialogContent className="max-h-[90dvh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle>Upload files</DialogTitle>
            <DialogDescription>
              Destination: {pendingUpload?.destination}. Category and tags apply
              to this batch.
            </DialogDescription>
          </DialogHeader>
          <form
            className="space-y-4"
            onSubmit={(event) => {
              event.preventDefault();
              if (!pendingUpload || operationInProgress.current) return;
              const data = new FormData(event.currentTarget);
              const tags = [
                ...new Set(
                  String(data.get("tags") ?? "")
                    .split(",")
                    .map((tag) => tag.trim())
                    .filter(Boolean),
                ),
              ];
              if (tags.length > 15 || tags.some((tag) => tag.length > 40)) {
                setUploadError(
                  "Use up to 15 tags, with no more than 40 characters per tag.",
                );
                return;
              }
              upload(pendingUpload.files, undefined, {
                parent: pendingUpload.parent,
                category: String(data.get("category") ?? ""),
                tags,
              });
              setPendingUpload(undefined);
            }}
          >
            <ul className="max-h-36 divide-y overflow-y-auto rounded-lg border border-slate-200 bg-slate-50 text-sm">
              {pendingUpload?.files.map((file, index) => (
                <li
                  key={index}
                  className="flex items-center justify-between gap-3 px-3 py-2"
                >
                  <span className="min-w-0 break-words">{file.name}</span>
                  <span className="shrink-0 tabular-nums text-slate-600">
                    {formatBytes(file.size)}
                  </span>
                </li>
              ))}
            </ul>
            <label className="block text-sm font-medium">
              Document category
              <select name="category" className={field}>
                <option value="">Uncategorized</option>
                {uploadCategories.map((category) => (
                  <option key={category}>{category}</option>
                ))}
              </select>
            </label>
            <label className="block text-sm font-medium">
              Tags (comma separated)
              <input
                name="tags"
                className={field}
                placeholder="e.g. December, Umrah, group booking"
                maxLength={650}
              />
            </label>
            {uploadError && (
              <p role="alert" className="text-sm text-rose-900">
                {uploadError}
              </p>
            )}
            <div className="flex flex-wrap gap-2">
              <button type="submit" className={primary} disabled={busy}>
                Start upload
              </button>
              <button
                type="button"
                className={button}
                onClick={() => setPendingUpload(undefined)}
              >
                Cancel
              </button>
            </div>
          </form>
        </DialogContent>
      </Dialog>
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
                type="search"
                aria-label="Search documents"
                className={
                  field + " pl-9 [&::-webkit-search-cancel-button]:hidden"
                }
                placeholder="Search names, references, tags or notes"
                maxLength={180}
                value={filters.q}
                onChange={(e) => updateFilter("q", e.currentTarget.value)}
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
                    onChange={(e) =>
                      updateFilter("type", e.currentTarget.value)
                    }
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
                      onChange={(e) => updateFilter(key, e.currentTarget.value)}
                    />
                  </label>
                ))}
                <label>
                  Uploaded by
                  <select
                    className={field}
                    value={filters.staff}
                    onChange={(e) =>
                      updateFilter("staff", e.currentTarget.value)
                    }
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
            <label className="min-w-32">
              <span className="sr-only">Sort documents</span>
              <select
                className={field}
                value={sort}
                onChange={(event) => {
                  reset();
                  setSort(
                    event.currentTarget.value as keyof typeof sortChoices,
                  );
                }}
              >
                {Object.entries(sortChoices).map(([value, name]) => (
                  <option key={value} value={value}>
                    {value === "auto" && search ? "Best match" : name}
                  </option>
                ))}
              </select>
            </label>
            <label className="flex items-center gap-2 rounded-lg border border-slate-300 bg-white px-2.5 text-sm text-indigo-900">
              {icons ? (
                <Grid2X2 size={16} aria-hidden="true" />
              ) : (
                <List size={16} aria-hidden="true" />
              )}
              <span className="font-semibold">View</span>
              <select
                aria-label="Document layout"
                className="min-h-10 rounded-md bg-transparent pr-1 text-sm text-slate-800"
                value={layout}
                onChange={(event) =>
                  setLayout(event.currentTarget.value as LibraryLayout)
                }
              >
                {Object.entries(layouts).map(([value, label]) => (
                  <option value={value} key={value}>
                    {label}
                  </option>
                ))}
              </select>
            </label>
          </div>
          {filtered && (
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-xs text-slate-600">
                {parent && view === "folder"
                  ? "Searching this folder and its subfolders"
                  : `Filtered results in ${department.name}`}
              </span>
              <button
                type="button"
                className="inline-flex items-center gap-1 rounded-lg bg-indigo-50 px-2 py-1 text-xs font-semibold text-indigo-900 hover:bg-indigo-100"
                onClick={() => {
                  reset();
                  setFilters(emptyFilters);
                  setSearch("");
                }}
              >
                <X size={13} aria-hidden="true" /> Clear search and filters
              </button>
            </div>
          )}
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
          {visibleSelection.length > 0 && (
            <div className="flex flex-wrap items-center gap-2 rounded-lg bg-indigo-50 p-2 text-sm">
              <span>{visibleSelection.length} selected</span>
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
                  onClick={() => {
                    setDetail(undefined);
                    setDialog("move");
                  }}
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
                      void apply(visibleSelection, {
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
                prepareUpload(Array.from(e.dataTransfer.files));
              }
            }}
          >
            {(searchPending || list.isPending) && (
              <p role="status" className="p-5 text-sm">
                {filters.q ? "Searching documents…" : "Loading documents…"}
              </p>
            )}
            {!searchPending && list.isSuccess && !rows.length && (
              <div className="grid justify-items-center gap-2 rounded-2xl border border-dashed border-indigo-200 bg-indigo-50/30 p-8 text-center text-sm text-slate-600">
                <FolderArtwork className="size-14" />
                {canUpload && !filtered
                  ? "No documents here. Choose files or drop them in this area."
                  : "No matching documents."}
              </div>
            )}
            {rows.length > 0 && (
              <div className="mb-2 flex items-center gap-2 rounded-lg bg-slate-50 px-3 py-2 text-xs font-semibold text-slate-600">
                <label className="flex min-w-0 flex-1 items-center gap-2">
                  <input
                    type="checkbox"
                    checked={pageSelected}
                    disabled={busy}
                    onChange={() =>
                      setSelected(pageSelected ? [] : pageSelection)
                    }
                  />
                  {rows.length > maxSelection
                    ? "Select first 50"
                    : "Select all on this page"}
                </label>
                {columns && (
                  <div
                    className="hidden w-48 shrink-0 grid-cols-[1fr_4rem] gap-2 pr-10 md:grid"
                    aria-hidden="true"
                  >
                    <span>Modified</span>
                    <span className="text-right">Size</span>
                  </div>
                )}
              </div>
            )}
            <ul
              className={
                icons
                  ? `grid gap-2 sm:gap-3 ${icons.columns}`
                  : "divide-y divide-slate-100 overflow-hidden rounded-xl border border-slate-200 empty:hidden"
              }
            >
              {rows.map((item) => (
                <ContextMenu key={item.id}>
                  <ContextMenuTrigger
                    asChild
                    disabled={item.kind !== "folder" || view === "trash"}
                  >
                    <li
                      className={
                        (icons
                          ? `relative flex-col justify-center rounded-xl border border-slate-200 px-2 pb-2 pt-5 shadow-sm ${icons.box} `
                          : "p-2.5 sm:p-3 ") +
                        "flex min-w-0 items-center gap-2 bg-white transition-colors hover:bg-indigo-50/40 data-[state=open]:bg-indigo-50"
                      }
                    >
                      <input
                        type="checkbox"
                        className={icons ? "absolute left-2 top-2" : undefined}
                        aria-label={"Select " + item.name}
                        checked={visibleSelection.includes(item.id)}
                        disabled={
                          !visibleSelection.includes(item.id) &&
                          visibleSelection.length >= maxSelection
                        }
                        onChange={(e) =>
                          setSelected(
                            e.target.checked
                              ? [...visibleSelection, item.id]
                              : visibleSelection.filter((id) => id !== item.id),
                          )
                        }
                      />
                      <button
                        className={`flex w-full min-w-0 flex-1 items-center gap-2 ${icons ? "flex-col justify-center text-center" : "text-left"}`}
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
                          <FolderArtwork
                            className={
                              icons?.icon ?? (columns ? "size-10" : "size-8")
                            }
                          />
                        ) : (
                          <span
                            className={`grid shrink-0 place-items-center rounded-xl bg-indigo-50 text-indigo-700 ${icons?.icon ?? "size-8"}`}
                          >
                            <FileText
                              className="size-[52%]"
                              aria-hidden="true"
                            />
                          </span>
                        )}
                        <span className="min-w-0 break-words text-sm font-semibold">
                          {item.name}
                          {item.starred && <span aria-label="Starred"> ★</span>}
                          <span className="block text-xs font-normal text-slate-600">
                            {[
                              item.category,
                              item.reference,
                              item.customer_name,
                              !columns &&
                                item.size_bytes != null &&
                                formatBytes(item.size_bytes),
                              view === "shared" && item.department_name,
                            ]
                              .filter(Boolean)
                              .join(" · ")}
                          </span>
                          {columns && item.size_bytes != null && (
                            <span className="block text-xs font-normal text-slate-600 md:hidden">
                              {formatBytes(item.size_bytes)}
                            </span>
                          )}
                        </span>
                      </button>
                      {item.parent_name &&
                        item.parent_id &&
                        (filtered || view !== "folder") &&
                        view !== "trash" &&
                        !scoped && (
                          <button
                            type="button"
                            className="max-w-24 truncate rounded-md px-1 text-xs font-medium text-indigo-800 hover:underline"
                            title={`Open containing folder: ${item.parent_name}`}
                            onClick={() => openFolder(item.parent_id!)}
                          >
                            {item.parent_name}
                          </button>
                        )}
                      {columns && (
                        <div className="hidden w-[9.5rem] shrink-0 grid-cols-[1fr_4rem] gap-2 text-xs tabular-nums text-slate-600 md:grid">
                          <span>
                            {item.updated_at
                              ? shortDate.format(new Date(item.updated_at))
                              : "—"}
                          </span>
                          <span className="text-right">
                            {item.size_bytes == null
                              ? "—"
                              : formatBytes(item.size_bytes)}
                          </span>
                        </div>
                      )}
                      {item.kind === "folder" && view !== "trash" && (
                        <button
                          type="button"
                          className={`grid size-9 shrink-0 place-items-center rounded-lg text-indigo-700 hover:bg-indigo-100 focus-visible:outline-2 focus-visible:outline-indigo-600 ${icons ? "absolute right-0 top-0" : ""}`}
                          aria-label={"Folder information for " + item.name}
                          title="Folder information"
                          onClick={() => setFolderInfo(item)}
                        >
                          <Info size={18} aria-hidden="true" />
                        </button>
                      )}
                      {columns &&
                        (item.kind === "file" || view === "trash") && (
                          <span
                            className="hidden size-9 shrink-0 md:block"
                            aria-hidden="true"
                          />
                        )}
                    </li>
                  </ContextMenuTrigger>
                  {item.kind === "folder" && view !== "trash" && (
                    <ContextMenuContent className="min-w-44 rounded-xl border-slate-200 p-1.5 shadow-xl">
                      <ContextMenuItem onSelect={() => openFolder(item.id)}>
                        <FolderOpen
                          size={16}
                          className="mr-2 text-indigo-700"
                        />{" "}
                        Open folder
                      </ContextMenuItem>
                      <ContextMenuItem onSelect={() => setFolderInfo(item)}>
                        <Info size={16} className="mr-2 text-indigo-700" />{" "}
                        Folder information
                      </ContextMenuItem>
                    </ContextMenuContent>
                  )}
                </ContextMenu>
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
      {folderInfo && (
        <FolderInfo
          key={folderInfo.id}
          folder={folderInfo}
          department={department}
          close={() => setFolderInfo(undefined)}
          openFolder={openFolder}
          manage={() => {
            setSelected([]);
            setDetail(folderInfo);
            setFolderInfo(undefined);
          }}
        />
      )}
      {detail && (
        <aside
          ref={detailPanel}
          className="space-y-3 rounded-2xl border border-indigo-100 bg-slate-50 p-4"
        >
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
                (dialog === "move" && !ids.length) ||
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
