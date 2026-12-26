import { useState, type ReactNode } from "react";
import { Eye, EyeOff } from "lucide-react";
import { Link } from "wouter";

export function DigitalWalletHero({ available, received, used, href, children }: {
  available: string; received: string; used: string; href: string; children?: ReactNode;
}) {
  const [masked, setMasked] = useState(true);
  const Icon = masked ? Eye : EyeOff;
  const value = (amount: string) => masked ? "••••••" : amount;
  return <>
    <section className="raudah-gradient relative isolate rounded-[24px] p-5 text-white tabular-nums">
      <div aria-hidden className="pointer-events-none absolute inset-0 -z-10 overflow-hidden rounded-[24px]">
        <div className="absolute -top-28 -right-24 size-80 rounded-full border-[24px] border-white/5 ring-1 ring-white/10" />
      </div>
      <div className="flex items-center justify-between">
        <h2 className="text-white">Available balance</h2>
        <Link href={href} className="inline-flex min-h-11 items-center rounded-full bg-white px-4 text-sm font-bold text-[#1C1F66] print:hidden">Full wallet →</Link>
      </div>
      <div className="my-4 flex items-center gap-2">
        <strong className="text-3xl wrap-anywhere">{value(available)}</strong>
        <button type="button" aria-label={masked ? "Show balances" : "Hide balances"} onClick={() => setMasked(!masked)} className="grid size-11 shrink-0 place-items-center rounded-full print:hidden"><Icon /></button>
      </div>
      <dl className="grid grid-cols-2 gap-3 border-t border-white/20 pt-4">
        <div><dt>Received</dt><dd className="font-bold wrap-anywhere">{value(received)}</dd></div>
        <div><dt>Used</dt><dd className="font-bold wrap-anywhere">{value(used)}</dd></div>
      </dl>
    </section>
    {children}
  </>;
}
