import * as Dialog from "@radix-ui/react-dialog";
import { X } from "lucide-react";
import type { ReactNode } from "react";

type PanelProps = {
  title: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  children: ReactNode;
};

// For navigation and details only. Face croppers need a dedicated centred dialog.
function Panel({ title, open, onOpenChange, children, bottom }: PanelProps & { bottom: boolean }) {
  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-[60] bg-[rgba(15,23,42,0.48)] print:hidden" />
        <Dialog.Content
          aria-describedby={undefined}
          className={`raudah-surface fixed z-[60] flex flex-col overflow-hidden bg-white text-[var(--raudah-body)] shadow-xl focus:outline-none print:hidden ${
            bottom
              ? "inset-x-0 bottom-0 max-h-[85dvh] rounded-t-[28px]"
              : "inset-y-0 right-0 h-[100dvh] w-full max-w-xl pt-[var(--raudah-safe-top)]"
          }`}
        >
          {bottom && (
            <div
              aria-hidden
              className="mx-auto mt-3 h-1 w-10 shrink-0 rounded-full bg-[var(--raudah-border)]"
            />
          )}
          <div className="flex shrink-0 items-center justify-between gap-4 border-b border-[var(--raudah-border)] px-5 py-3">
            <Dialog.Title className="truncate text-xl font-bold text-[#0F172A]">
              {title}
            </Dialog.Title>
            <Dialog.Close
              aria-label="Close"
              className="grid size-11 shrink-0 place-items-center rounded-full text-[#334155] hover:bg-[var(--raudah-indigo-tint)] focus-visible:outline-2 focus-visible:outline-[#2D3199]"
            >
              <X size={20} aria-hidden />
            </Dialog.Close>
          </div>
          <div className="min-h-0 flex-1 overflow-y-auto overscroll-y-contain px-5 pt-4 pb-[calc(1.25rem+var(--raudah-safe-bottom))]">
            {children}
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

export const BottomSheet = (props: PanelProps) => <Panel {...props} bottom />;

export const SlideOverDrawer = (props: PanelProps) => <Panel {...props} bottom={false} />;
