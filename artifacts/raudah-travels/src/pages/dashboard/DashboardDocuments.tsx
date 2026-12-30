import LoadError from "./LoadError";
import { useState, useRef } from "react";
import { type CreateDocumentBodyType, useListDocuments, getListDocumentsQueryKey, useCreateDocument } from "@workspace/api-client-react";
import { useQueryClient } from "@tanstack/react-query";
import { Card, CardContent } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { FileText, Upload, Plus, Eye, Download } from "lucide-react";
import { Skeleton } from "@/components/ui/skeleton";
import { useToast } from "@/hooks/use-toast";
import { uploadFile } from "@/lib/upload";

const pageSize = 20;
const uploadTypes = {
  passport: { label: "Passport", folder: "passports" },
  vaccine_certificate: { label: "Vaccination certificate", folder: "documents" },
  payment_receipt: { label: "Payment receipt", folder: "receipts" },
} satisfies Record<CreateDocumentBodyType, { label: string; folder: Parameters<typeof uploadFile>[1] }>;
const typeIcons: Record<string, string> = { passport: "🛂", visa: "🗂", flight_ticket: "✈", hotel_voucher: "📋" };
const statusConfig: Record<string, { label: string; color: string }> = {
  pending: { label: "Pending Review", color: "bg-yellow-100 text-yellow-800 border-yellow-200" },
  approved: { label: "Ready", color: "bg-green-100 text-green-800 border-green-200" },
  verified: { label: "Verified", color: "bg-green-100 text-green-800 border-green-200" },
  rejected: { label: "Rejected", color: "bg-red-100 text-red-800 border-red-200" },
};

export default function DashboardDocuments() {
  const { toast } = useToast();
  const qc = useQueryClient();
  const [offset, setOffset] = useState(0);
  const { data, isLoading, isError, isPaused, refetch } = useListDocuments({ limit: pageSize, offset });
  const createDocument = useCreateDocument();
  const [open, setOpen] = useState(false);
  const [form, setForm] = useState({ type: "passport" as CreateDocumentBodyType, fileName: "", url: "" });
  const [fileLoading, setFileLoading] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);

  const selection = useRef(0);
  const documents = data?.documents || [];

  const handleFileChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const current = ++selection.current;
    setForm(f => ({ ...f, fileName: "", url: "" }));
    setFileLoading(true);
    try {
      const url = await uploadFile(file, uploadTypes[form.type].folder);
      if (current === selection.current) setForm((f) => ({ ...f, fileName: file.name, url }));
    } catch (err: any) {
      if (current !== selection.current) return;
      toast({ title: "Upload failed", description: err.message || "Please try again.", variant: "destructive" });
      e.target.value = "";
    } finally {
      if (current === selection.current) setFileLoading(false);
    }
  };

  const resetForm = (type: CreateDocumentBodyType = "passport") => {
    selection.current++;
    setFileLoading(false);
    setForm({ type, fileName: "", url: "" });
    if (fileInputRef.current) fileInputRef.current.value = "";
  };

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (fileLoading || createDocument.isPending) return;
    if (!form.url) {
      toast({ title: "No file selected", description: "Please choose a file to upload.", variant: "destructive" });
      return;
    }
    createDocument.mutate(
      { data: { type: form.type, url: form.url, fileName: form.fileName } },
      {
        onSuccess: () => {
          toast({ title: "Document uploaded", description: "Your document has been submitted for review." });
          setOffset(0);
          qc.invalidateQueries({ queryKey: getListDocumentsQueryKey() });
          setOpen(false);
          resetForm();
        },
        onError: () => toast({ title: "Upload failed", description: "Could not upload document.", variant: "destructive" }),
      }
    );
  };

  return (
    <div className="space-y-6" data-testid="page-dashboard-documents">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold font-serif text-primary">Documents</h1>
          <p className="text-muted-foreground text-sm mt-1">Manage your travel documents</p>
        </div>
        <Dialog open={open} onOpenChange={(next) => {
          if (createDocument.isPending) return;
          if (!next) resetForm();
          setOpen(next);
        }}>
          <DialogTrigger asChild>
            <Button className="bg-accent text-accent-foreground hover:bg-accent/90" data-testid="button-upload-document">
              <Plus className="w-4 h-4 mr-2" /> Upload Document
            </Button>
          </DialogTrigger>
          <DialogContent className="sm:max-w-md">
            <DialogHeader>
              <DialogTitle className="font-serif">Upload Document</DialogTitle>
            </DialogHeader>
            <form onSubmit={handleSubmit} className="space-y-4">
              <div>
                <Label htmlFor="upload-type">Document type</Label>
                <Select disabled={createDocument.isPending} value={form.type} onValueChange={(value) => {
                  // The selected type controls which department can open the file.
                  if (value !== form.type && Object.hasOwn(uploadTypes, value)) resetForm(value as CreateDocumentBodyType);
                }}>
                  <SelectTrigger id="upload-type" data-testid="select-doc-type"><SelectValue /></SelectTrigger>
                  <SelectContent>
                    {Object.entries(uploadTypes).map(([value, { label }]) => (
                      <SelectItem key={value} value={value}>{label}</SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                {form.type === "payment_receipt" && (
                  <p className="mt-1 text-xs text-muted-foreground">This saves a copy only. It does not mark a booking as paid.</p>
                )}
              </div>
              <div>
                <Label htmlFor="fileUpload">Select File</Label>
                <Input
                  id="fileUpload"
                  ref={fileInputRef}
                  type="file"
                  disabled={createDocument.isPending}
                  accept=".pdf,.jpg,.jpeg,.png,.webp"
                  onChange={handleFileChange}
                  required
                  data-testid="input-file-upload"
                />
                {form.fileName && !fileLoading && (
                  <p className="text-xs text-emerald-600 mt-1 font-medium truncate">✓ {form.fileName}</p>
                )}
                <p className="text-xs text-muted-foreground mt-1">PDF under 2 MB · JPG, PNG or WebP up to 3 MB before compression</p>
              </div>
              <Button
                type="submit"
                className="w-full bg-primary"
                disabled={createDocument.isPending || fileLoading || !form.url}
                data-testid="button-submit-document"
              >
                <Upload className="w-4 h-4 mr-2" />
                {fileLoading ? "Uploading file…" : createDocument.isPending ? "Saving…" : "Upload Document"}
              </Button>
            </form>
          </DialogContent>
        </Dialog>
      </div>

      {isError || isPaused || (!isLoading && (!Array.isArray(data?.documents))) ? <LoadError subject="your documents" retry={refetch} /> : isLoading ? (
        <div className="space-y-3">{[1, 2, 3].map((i) => <Skeleton key={i} className="h-20 w-full" />)}</div>
      ) : documents.length === 0 ? (
        <Card className="border-dashed">
          <CardContent className="flex flex-col items-center justify-center py-16 text-center">
            <FileText className="w-12 h-12 text-muted-foreground/40 mb-4" />
            <h3 className="font-semibold text-lg mb-2">{offset ? "No more documents" : "No documents yet"}</h3>
            <p className="text-muted-foreground">{offset ? "Go back to see your earlier results." : "Upload a passport, vaccination certificate or payment receipt. Issued documents will appear here too."}</p>
          </CardContent>
        </Card>
      ) : (
        <div className="space-y-3">
          {documents.map((doc) => {
            const config = statusConfig[doc.status] || statusConfig.pending;
            const privateDownload = doc.status === "approved" &&
              doc.url === `/api/documents/${doc.id}/ehajj-download`;
            return (
              <Card key={doc.id} data-testid={`card-document-${doc.id}`}>
                <CardContent className="p-4 flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
                  <div className="flex min-w-0 items-center gap-3">
                    <div className="w-10 h-10 rounded-lg bg-primary/10 flex items-center justify-center text-lg shrink-0">
                      {typeIcons[doc.type] || "📄"}
                    </div>
                    <div className="min-w-0 [overflow-wrap:anywhere]">
                      <p className="font-medium capitalize">{doc.type === "vaccine_certificate" ? "Vaccination certificate" : doc.type.replaceAll("_", " ")}</p>
                      <p className="text-xs text-muted-foreground">{doc.fileName && `${doc.fileName} • `}{new Date(doc.createdAt).toLocaleDateString()}</p>
                    </div>
                  </div>
                  <div className="flex shrink-0 items-center justify-between gap-3">
                    <span className={`text-xs px-2.5 py-0.5 rounded-full border font-medium ${config.color}`}>{config.label}</span>
                    {privateDownload ? (
                      <Button asChild variant="outline" size="sm">
                        <a href={doc.url} download aria-label={`Download ${doc.fileName || "travel document"}`}>
                          <Download className="w-4 h-4" aria-hidden="true" />
                          <span>Download</span>
                        </a>
                      </Button>
                    ) : (
                      <Button variant="ghost" size="icon" className="h-8 w-8" aria-label={`View ${doc.fileName || "document"}`} data-testid={`button-view-doc-${doc.id}`}
                        onClick={() => window.open(doc.url, "_blank", "noopener,noreferrer")}>
                        <Eye className="w-4 h-4" />
                      </Button>
                    )}
                  </div>
                </CardContent>
              </Card>
            );
          })}
        </div>
      )}
      {data && !isError && !isPaused && (offset > 0 || data.total > pageSize) && (
        <nav aria-label="Document pages" className="flex flex-wrap items-center justify-between gap-2">
          <Button variant="outline" disabled={!offset} onClick={() => setOffset(Math.max(0, offset - pageSize))}>Previous</Button>
          <span className="text-sm" aria-live="polite">{documents.length ? `${offset + 1}–${offset + documents.length} of ${data.total}` : "End of list"}</span>
          <Button variant="outline" disabled={offset + pageSize >= data.total} onClick={() => setOffset(offset + pageSize)}>Next</Button>
        </nav>
      )}
    </div>
  );
}
