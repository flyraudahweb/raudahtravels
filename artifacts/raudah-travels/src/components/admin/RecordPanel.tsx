import { useRef, type ReactNode } from "react";
import * as Dialog from "@radix-ui/react-dialog";
import { X } from "lucide-react";

// Use the existing controlled Dialog root. Keep confirmations, payment forms
// and face cropping in their own portals, outside this scroll container.
export function RecordPanel({ children, wide = false, busy = false }: {
  children: ReactNode; wide?: boolean; busy?: boolean;
}) {
  const opener = useRef<HTMLElement | null>(null);
  return (
    <Dialog.Portal>
      <Dialog.Overlay className="fixed inset-0 z-50 bg-[#10133D]/45" />
      <Dialog.Content aria-describedby={undefined}
        className={`ops-panel fixed right-0 top-0 z-50 flex h-dvh w-full flex-col overflow-y-auto overscroll-contain bg-white shadow-2xl outline-none ${wide ? "sm:max-w-3xl" : "sm:max-w-xl"}`}
        onOpenAutoFocus={event => {
          const target = document.activeElement;
          opener.current = target instanceof HTMLElement ? target : null;
          event.preventDefault();
          (event.currentTarget as HTMLElement).focus({ preventScroll: true });
        }}
        onCloseAutoFocus={event => {
          if (opener.current?.isConnected && !opener.current.closest('[aria-hidden="true"]')) {
            event.preventDefault();
            opener.current.focus({ preventScroll: true });
          }
        }}>
        <Dialog.Close disabled={busy} aria-label="Close details"
          className="ops-panel-close absolute right-3 z-20 grid size-11 place-items-center rounded-full border border-[#DCE3F0] bg-white text-[#1C1F66] hover:bg-[#EEF0FF] focus-visible:ring-2 focus-visible:ring-[#F46421]">
          <X size={19} aria-hidden />
        </Dialog.Close>
        {children}
      </Dialog.Content>
    </Dialog.Portal>
  );
}
