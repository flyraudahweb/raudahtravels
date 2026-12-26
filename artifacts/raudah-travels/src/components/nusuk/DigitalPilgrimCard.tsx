import { useEffect, useState } from "react";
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
  onSave?: () => void;
  onPrint?: () => void;
};

function safeDocumentHref(url?: string): string | undefined {
  if (!url) return undefined;
  const trimmed = url.trim();
  return /^(\/(?!\/)|https?:\/\/)/i.test(trimmed) ? trimmed : undefined;
}

export function DigitalPilgrimCard(pass: Pass) {
  const [portraitFailed, setPortraitFailed] = useState(false);

  useEffect(() => {
    setPortraitFailed(false);
  }, [pass.portrait]);

  const visaHref = safeDocumentHref(pass.visaUrl);
  const ticketHref = safeDocumentHref(pass.ticketUrl);
  const qrPayload = pass.qrValue.trim();
  const hasActions = Boolean(pass.onSave || pass.onPrint || visaHref || ticketHref);
  const action =
    "flex min-h-11 items-center justify-center rounded-xl bg-white px-3 font-bold text-[#1C1F66] hover:bg-[#EEF0FF] focus-visible:outline-2 focus-visible:outline-white";

  return (
    <article className="raudah-gradient mx-auto max-w-sm rounded-[24px] border-t-4 border-[#FF3B00] p-5 text-center wrap-anywhere text-white tabular-nums">
      <img
        src="/logo.png"
        alt="Raudah Travels & Tours"
        className="mx-auto w-28 brightness-0 invert"
      />
      <div className="mx-auto mt-6 mb-4 grid size-24 place-items-center overflow-hidden rounded-full bg-[#2D3199] ring-8 ring-white/10">
        {pass.portrait && !portraitFailed ? (
          <img
            className="size-24 rounded-full object-cover"
            src={pass.portrait}
            alt=""
            onError={() => setPortraitFailed(true)}
          />
        ) : (
          <UserRound size={40} aria-hidden />
        )}
      </div>
      <h2 className="text-xl font-bold text-white">{pass.name}</h2>
      <p className="my-2 text-white/90">
        {pass.packageTier} · {pass.departure}
      </p>
      <div className="flex flex-wrap justify-center gap-2 text-sm">
        <span className="rounded-full bg-white/10 px-3 py-1">{pass.nationality}</span>
        <span className="rounded-full bg-[#EEF0FF] px-3 py-1 font-semibold text-[#1C1F66]">
          Visa · {pass.visaStatus}
        </span>
      </div>
      {qrPayload && (
        <div className="mx-auto mt-5 inline-block rounded-xl bg-white p-1">
          <QRCodeCanvas
            title="Pilgrim verification"
            value={qrPayload}
            size={180}
            marginSize={4}
            bgColor="#FFFFFF"
            fgColor="#0F172A"
            level="M"
            className="rounded-lg"
          />
        </div>
      )}
      <p className="mt-2 font-bold tracking-wide">{pass.reference}</p>
      {hasActions && (
        <div className="mt-5 grid grid-cols-2 gap-2 print:hidden">
          {pass.onSave && (
            <button type="button" onClick={pass.onSave} className={action}>
              Save
            </button>
          )}
          {pass.onPrint && (
            <button type="button" onClick={pass.onPrint} className={action}>
              Print
            </button>
          )}
          {visaHref && (
            <a
              className={action}
              href={visaHref}
              target="_blank"
              rel="noopener noreferrer"
            >
              Visa PDF
            </a>
          )}
          {ticketHref && (
            <a
              className={action}
              href={ticketHref}
              target="_blank"
              rel="noopener noreferrer"
            >
              Ticket PDF
            </a>
          )}
        </div>
      )}
    </article>
  );
}
