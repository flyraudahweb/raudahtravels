import { Check, ChevronRight, type LucideIcon } from "lucide-react";

export function JourneyStepper({ steps, current }: {
  steps: { label: string; icon?: LucideIcon }[];
  /** Zero-based position. Use steps.length when complete. */
  current: number;
}) {
  return (
    <ol aria-label="Journey progress" className="raudah-card flex flex-col gap-3 p-4 lg:flex-row lg:items-center">
      {steps.map(({ label, icon: Icon }, index) => (
        <li key={label} aria-current={index === current ? "step" : undefined} className="flex flex-1 items-center gap-3 lg:flex-col lg:text-center">
          <div className="relative flex justify-center lg:w-full">
            <span className={`grid size-10 place-items-center rounded-full font-bold tabular-nums ${index < current
              ? "bg-[#2D3199] text-white" : index === current
                ? "text-[#1C1F66] ring-2 ring-[#FF3B00]" : "border border-[#DCE3F0] text-[#64748B]"}`}>
              {index < current ? <><Check /><span className="sr-only">Completed</span></> : Icon ? <Icon size={20} /> : index + 1}
            </span>
            {index < steps.length - 1 && <ChevronRight aria-hidden className="absolute top-2 -right-4 hidden text-[#64748B] lg:block" />}
          </div>
          <span className="text-sm font-bold">{label}</span>
        </li>
      ))}
    </ol>
  );
}
