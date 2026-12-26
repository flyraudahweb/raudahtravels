import { useState, type ReactNode } from "react";
import { Eye, EyeOff } from "lucide-react";
import { Link } from "wouter";

export function DigitalWalletHero({
  visible,
  onVisibilityChange,
  available,
  received,
  used,
  href,
  actionLabel = "Full wallet →",
  children,
}: {
  visible?: boolean;
  onVisibilityChange?: (visible: boolean) => void;
  available: string;
  received: string;
  used: string;
  href?: string;
  actionLabel?: string;
  children?: ReactNode;
}) {
  const [hidden, setHidden] = useState(true);
  const masked = visible === undefined ? hidden : !visible;
  const Icon = masked ? Eye : EyeOff;

  function renderAmount(amount: string, label: string) {
    if (!masked) return amount;
    return (
      <>
        <span aria-hidden="true">••••••</span>
        <span className="sr-only">{label} hidden</span>
      </>
    );
  }

  return (
    <>
      <section className="raudah-gradient relative isolate rounded-[24px] p-5 text-white tabular-nums">
        <div
          aria-hidden
          className="pointer-events-none absolute inset-0 -z-10 overflow-hidden rounded-[24px]"
        >
          <div className="absolute -top-28 -right-24 size-80 rounded-full border-[24px] border-white/5 ring-1 ring-white/10" />
        </div>
        <div className="flex items-center justify-between gap-3">
          <h2 className="text-sm sm:text-base font-bold text-white">Available balance</h2>
          {href && (
            <Link
              href={href}
              className="inline-flex min-h-11 items-center whitespace-nowrap rounded-full bg-white px-3 text-sm font-bold text-[#1C1F66] hover:bg-[#EEF0FF] print:hidden"
            >
              {actionLabel}
            </Link>
          )}
        </div>
        <div className="my-4 flex items-center gap-2">
          <strong className="text-3xl wrap-anywhere">
            {renderAmount(available, "Available balance")}
          </strong>
          <button
            type="button"
            aria-pressed={!masked}
            aria-label={masked ? "Show balances" : "Hide balances"}
            onClick={() => { setHidden(!masked); onVisibilityChange?.(masked); }}
            className="grid size-11 shrink-0 place-items-center rounded-full hover:bg-white/15 focus-visible:outline-2 focus-visible:outline-white print:hidden"
          >
            <Icon aria-hidden />
          </button>
        </div>
        <dl className="grid grid-cols-2 gap-3 border-t border-white/20 pt-4">
          <div>
            <dt className="text-sm text-white/80">Received</dt>
            <dd className="font-bold wrap-anywhere">
              {renderAmount(received, "Received balance")}
            </dd>
          </div>
          <div>
            <dt className="text-sm text-white/80">Used</dt>
            <dd className="font-bold wrap-anywhere">
              {renderAmount(used, "Used balance")}
            </dd>
          </div>
        </dl>
      </section>
      {children}
    </>
  );
}
