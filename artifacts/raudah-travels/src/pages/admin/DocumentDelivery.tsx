import { useRef, useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import type { VisaApp } from "./AdminVisaManagement";

export function BookingAttachments({
  bookingId,
  channel,
}: {
  bookingId: string;
  channel: string;
}) {
  const [open, setOpen] = useState(false);
  const query = useQuery<VisaApp | null>({
    queryKey: ["chat-travel-files", bookingId],
    enabled: open,
    retry: false,
    gcTime: 0,
    queryFn: async () => {
      const result = await fetch(
        "/api/admin/visa?bookingId=" + encodeURIComponent(bookingId),
        { credentials: "include" },
      );
      if (!result.ok) throw new Error("Unable to check travel documents.");
      const data = await result.json();
      return data.visas.find((v: VisaApp) => v.bookingId === bookingId) ?? null;
    },
  });
  const visa = query.data;
  return (
    <details
      onToggle={(e) => setOpen(e.currentTarget.open)}
      className="rounded-xl border bg-indigo-50/50 p-3 text-sm"
    >
      <summary className="cursor-pointer font-semibold text-primary">
        Visa and flight ticket
      </summary>
      {open &&
        (query.isFetching ? (
          "Checking saved files…"
        ) : query.isError ? (
          "Unable to check files. Reopen to retry."
        ) : visa &&
          (visa.ticketDocumentUrl ||
            (visa.status === "approved" && visa.visaDocumentUrl)) ? (
          <DocumentDelivery
            key={visa.id + visa.updatedAt}
            visa={visa}
            initial={channel}
            expanded
          />
        ) : (
          "Save a ticket or approved visa in Visa Management first."
        ))}
    </details>
  );
}

export function DocumentDelivery({
  visa,
  initial = "whatsapp",
  expanded = false,
}: {
  visa: VisaApp;
  initial?: string;
  expanded?: boolean;
}) {
  const [channel, setChannel] = useState(
    initial === "telegram" ? "telegram" : "whatsapp",
  );
  const sendLockRef = useRef(false);
  const delivery = useMutation({
    mutationFn: async (kind: string) => {
      const response = await fetch(
        "/api/admin/visa/" + visa.id + "/send-document",
        {
          method: "POST",
          credentials: "include",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ version: visa.updatedAt, kind, channel }),
        },
      );
      const raw = await response.text().catch(() => "");
      let result: Record<string, any> = {};
      if (raw) {
        try {
          const parsed = JSON.parse(raw);
          if (parsed && typeof parsed === "object") result = parsed;
        } catch {
          // Non-JSON proxy error (e.g. 502/504 HTML)
        }
      }
      if (!response.ok)
        throw new Error(result.error || result.message || "Please refresh and try again.");
      return (result.message as string) || "Delivery requested.";
    },
    onSettled: () => {
      sendLockRef.current = false;
    },
  });
  if (
    !(visa.visaDocumentUrl && visa.status === "approved") &&
    !visa.ticketDocumentUrl
  )
    return null;
  return (
    <details open={expanded} className="mt-1 text-xs text-primary max-w-52">
      <summary className="cursor-pointer font-semibold">Send file</summary>
      <select
        className="my-2 w-full rounded-lg border p-2"
        aria-label="Delivery channel"
        disabled={delivery.isPending}
        value={channel}
        onChange={(e) => {
          setChannel(e.target.value);
          delivery.reset();
        }}
      >
        <option value="whatsapp">WhatsApp</option>
        <option value="telegram">Telegram</option>
      </select>
      {["visa", "ticket"]
        .filter((kind) =>
          kind === "visa"
            ? visa.status === "approved" && visa.visaDocumentUrl
            : visa.ticketDocumentUrl,
        )
        .map((kind) => (
          <button
            key={kind}
            type="button"
            className="mb-1 block w-full rounded-lg bg-primary px-2 py-2 text-white disabled:opacity-50"
            disabled={delivery.isPending}
            onClick={() => {
              if (sendLockRef.current || delivery.isPending) return;
              if (
                window.confirm(
                  "Send the saved " +
                    kind +
                    " for " +
                    (visa.booking?.reference || visa.bookingId) +
                    " to the customer via " +
                    (channel === "whatsapp" ? "WhatsApp" : "Telegram") +
                    "?",
                )
              ) {
                if (sendLockRef.current || delivery.isPending) return;
                sendLockRef.current = true;
                delivery.mutate(kind);
              }
            }}
          >
            Send {kind}
          </button>
        ))}
      <p role="status" className="whitespace-normal">
        {delivery.isPending
          ? "Requesting delivery…"
          : delivery.error?.message || delivery.data}
      </p>
    </details>
  );
}
