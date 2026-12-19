export default function LoadError({ subject, retry }: { subject: string; retry: () => unknown }) {
  return (
    <div role="alert" className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-amber-200 bg-amber-50 p-5 text-sm text-amber-950">
      <p>We couldn’t load {subject}. Check your connection and try again.</p>
      <button type="button" onClick={() => retry()} className="rounded-xl bg-[#2D3199] px-4 py-2 font-bold text-white hover:bg-[#1C1F66]">
        Try again
      </button>
    </div>
  );
}
