import { QRCodeCanvas } from "qrcode.react";
import { UserRound } from "lucide-react";

type Pass = {
  name: string;
  reference: string;
  portrait?: string;
  nationality: string;
  packageTier: string;
  departure: string;
  visaStatus: string;
  // Supply the approved public verification payload only.
  qrValue: string;
  visaUrl?: string;
  ticketUrl?: string;
  onSave: () => void;
  onPrint: () => void;
};

export function DigitalPilgrimCard(pass: Pass) {
  const action = "flex min-h-11 items-center justify-center rounded-xl bg-white px-3 font-bold text-[#1C1F66]";
  return (
    <article className="raudah-gradient mx-auto max-w-sm rounded-[24px] border-t-4 border-[#FF3B00] p-5 text-center wrap-anywhere text-white tabular-nums">
      <img src="/logo.png" alt="Raudah Travels & Tours" className="mx-auto w-28 brightness-0 invert" />
      <div className="mx-auto mt-6 mb-4 grid size-24 place-items-center rounded-full bg-[#2D3199] ring-8 ring-white/10">
        {pass.portrait ? <img className="size-24 rounded-full object-cover" src={pass.portrait} alt="" /> : <UserRound size={40} />}
      </div>
      <h2 className="text-xl font-bold text-white">{pass.name}</h2>
      <p className="my-2">{pass.packageTier} · {pass.departure}</p>
      <div className="flex flex-wrap justify-center gap-2 text-sm">
        <span className="rounded-full bg-white/10 px-3 py-1">{pass.nationality}</span>
        <span className="rounded-full bg-[#EEF0FF] px-3 py-1 text-[#1C1F66]">Visa · {pass.visaStatus}</span>
      </div>
      <QRCodeCanvas title="Pilgrim verification" value={pass.qrValue} size={180} marginSize={4} className="mx-auto mt-5 rounded-xl" />
      <p className="mt-2 font-bold tracking-wide">{pass.reference}</p>
      <div className="mt-5 grid grid-cols-2 gap-2 print:hidden">
        <button type="button" onClick={pass.onSave} className={action}>Save</button>
        <button type="button" onClick={pass.onPrint} className={action}>Print</button>
        {pass.visaUrl && <a className={action} href={pass.visaUrl}>Visa PDF</a>}
        {pass.ticketUrl && <a className={action} href={pass.ticketUrl}>Ticket PDF</a>}
      </div>
    </article>
  );
}
