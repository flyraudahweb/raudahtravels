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
        <Dialog.Content aria-describedby={undefined} className={`raudah-surface fixed z-[60] overflow-y-auto overscroll-y-contain bg-white px-5 pb-[calc(1.25rem+var(--raudah-safe-bottom))] shadow-xl print:hidden ${bottom
          ? "inset-x-0 bottom-0 max-h-[85dvh] rounded-t-[28px]"
          : "inset-y-0 right-0 w-full max-w-xl pt-[var(--raudah-safe-top)]"}`}>
          {bottom && <div aria-hidden className="mx-auto mt-3 h-1 w-10 rounded-full bg-[var(--raudah-border)]" />}
          <div className="flex items-center justify-between gap-4 py-3">
            <Dialog.Title className="text-xl font-bold">{title}</Dialog.Title>
            <Dialog.Close aria-label="Close" className="grid size-11 place-items-center rounded-full hover:bg-[var(--raudah-indigo-tint)]">
              <X size={20} />
            </Dialog.Close>
          </div>
          {children}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

export const BottomSheet = (props: PanelProps) => <Panel {...props} bottom />;

export const SlideOverDrawer = (props: PanelProps) => <Panel {...props} bottom={false} />;
