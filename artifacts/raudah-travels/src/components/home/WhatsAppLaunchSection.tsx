import { useEffect, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link } from "wouter";
import { ArrowRight, MessageCircle, Play, Send } from "lucide-react";

const WEB_VIDEO_SRC = "/videos/raudah-whatsapp-launch-web.mp4";
const WEB_POSTER_SRC = "/videos/raudah-whatsapp-launch-web-poster.jpg";
const MOBILE_VIDEO_SRC = "/videos/raudah-whatsapp-launch-mobile.mp4";
const MOBILE_POSTER_SRC = "/videos/raudah-whatsapp-launch-mobile-poster.jpg";
// Keep previews local unless explicitly testing the public Hostinger origin.
const mediaMode = import.meta.env.VITE_FLYRAUDAH_MEDIA;
const useMediaHost = mediaMode === "on" || (mediaMode !== "off" &&
  typeof window !== "undefined" && ["flyraudah.com.ng", "www.flyraudah.com.ng"].includes(window.location.hostname));

interface PublicChannelLinks {
  enabled?: boolean;
  whatsappEnabled?: boolean;
  whatsappSandbox?: boolean;
  whatsappStartText?: string;
  whatsappUrl?: string | null;
  telegramEnabled?: boolean;
  telegramUrl?: string | null;
}

export function useRegistrationLinks() {
  const { data: channels } = useQuery<PublicChannelLinks | null>({
    queryKey: ["public-channel-registration-home"],
    queryFn: async () => {
      try {
        const res = await fetch("/api/public/channel-registration");
        if (!res.ok) return null;
        return (await res.json()) as PublicChannelLinks;
      } catch {
        return null;
      }
    },
    staleTime: 60_000,
  });

  return channels;
}

export default function WhatsAppLaunchSection() {
  const channels = useRegistrationLinks();
  const [isDesktop, setIsDesktop] = useState<boolean>(() =>
    typeof window !== "undefined"
      ? window.matchMedia("(min-width: 768px)").matches
      : true,
  );
  const [hasStarted, setHasStarted] = useState(false);
  const videoRef = useRef<HTMLVideoElement | null>(null);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const mq = window.matchMedia("(min-width: 768px)");
    const onChange = (e: MediaQueryListEvent) => {
      setIsDesktop(e.matches);
      setHasStarted(false);
    };
    setIsDesktop(mq.matches);
    mq.addEventListener("change", onChange);
    return () => mq.removeEventListener("change", onChange);
  }, []);

  const handlePlayClick = () => {
    const el = videoRef.current;
    if (!el) return;
    setHasStarted(true);
    void el.play().catch(() => {
      // User can still use native controls if browser blocks programmatic play
    });
  };

  const whatsappUrl = channels?.whatsappEnabled ? channels.whatsappUrl : null;
  const whatsappSandbox = Boolean(channels?.whatsappSandbox);
  const whatsappStartText = channels?.whatsappStartText || "Join total-lead";
  const telegramUrl = channels?.telegramEnabled ? channels.telegramUrl : null;
  const film = isDesktop ? WEB_VIDEO_SRC : MOBILE_VIDEO_SRC;
  const hostedFilm = `https://media.flyraudah.com.ng${film}`;

  useEffect(() => {
    const video = videoRef.current;
    if (!video || !useMediaHost) return;
    let waiting: number | undefined;
    let switched = false;
    let resume = false;
    let position = 0;
    const clearWait = () => {
      window.clearTimeout(waiting);
      waiting = undefined;
    };
    const play = () => { resume = true; };
    const pause = () => {
      if (!switched && !video.error) resume = false;
      clearWait();
    };
    const restore = () => {
      if (position > 0 && Number.isFinite(video.duration)) {
        video.currentTime = Math.min(position, video.duration);
      }
      if (resume) void video.play().catch(() => {
        if (videoRef.current === video && video.paused) setHasStarted(false);
      });
    };
    const recover = () => {
      clearWait();
      // Native source selection handles initial failures. A later range
      // failure after metadata needs an explicit, one-way switch.
      if (switched || video.currentSrc !== hostedFilm || video.ended) return;
      switched = true;
      position = video.currentTime;
      video.addEventListener("loadedmetadata", restore, { once: true });
      video.preload = "auto";
      video.src = film;
      video.load();
    };
    const onError = (event: Event) => {
      if (event.target === video) recover();
    };
    const onWait = () => {
      if (switched || !resume || waiting !== undefined || video.currentSrc !== hostedFilm) return;
      waiting = window.setTimeout(recover, 10_000);
    };
    video.addEventListener("play", play);
    video.addEventListener("pause", pause);
    video.addEventListener("playing", clearWait);
    video.addEventListener("waiting", onWait);
    video.addEventListener("error", onError);
    return () => {
      clearWait();
      video.removeEventListener("play", play);
      video.removeEventListener("pause", pause);
      video.removeEventListener("playing", clearWait);
      video.removeEventListener("waiting", onWait);
      video.removeEventListener("error", onError);
      video.removeEventListener("loadedmetadata", restore);
    };
  }, [film, hostedFilm]);

  return (
    <section
      id="whatsapp-experience"
      aria-labelledby="whatsapp-launch-heading"
      className="bg-gradient-to-b from-[#F6F8FE] to-white py-12 md:py-16 border-t border-slate-200/70"
    >
      <div className="mx-auto max-w-7xl px-4 md:px-8">
        <div className="mx-auto max-w-2xl text-center">
          <span className="inline-flex items-center gap-2 rounded-full border border-[#DCE3F0] bg-[#EEF0FF] px-3.5 py-1 text-xs font-bold uppercase tracking-wider text-[#2D3199]">
            <span className="h-2 w-2 rounded-full bg-[#F46421]" />
            New · WhatsApp &amp; Telegram
          </span>
          <h2
            id="whatsapp-launch-heading"
            className="mt-3 text-balance text-2xl font-bold tracking-tight text-slate-900 sm:text-3xl md:text-4xl"
          >
            Register for Hajj &amp; Umrah inside WhatsApp
          </h2>
          <p className="mt-3 text-sm leading-relaxed text-slate-600 md:text-base">
            Snap a passport photo, choose your package, and complete payment via
            Paystack — with instant official receipts and live updates.
          </p>
        </div>

        <div className="mt-8 flex justify-center">
          <div
            className={
              isDesktop
                ? "relative w-full max-w-5xl overflow-hidden rounded-2xl border border-slate-200/90 bg-[#080A21] shadow-[0_24px_70px_rgba(28,31,102,0.16)] aspect-video"
                : "relative w-full max-w-[340px] overflow-hidden rounded-[28px] border-4 border-slate-900 bg-[#080A21] shadow-[0_24px_60px_rgba(28,31,102,0.22)] aspect-[9/16]"
            }
          >
            <video
              key={isDesktop ? "desktop-launch" : "mobile-launch"}
              ref={videoRef}
              crossOrigin={useMediaHost ? "anonymous" : undefined}
              poster={isDesktop ? WEB_POSTER_SRC : MOBILE_POSTER_SRC}
              controls
              playsInline
              preload="none"
              onPlay={() => setHasStarted(true)}
              aria-label="Raudah Travels WhatsApp Registration Product Launch Video"
              className="h-full w-full object-cover"
            >
              {useMediaHost && <source src={hostedFilm} type="video/mp4" />}
              <source src={film} type="video/mp4" />
            </video>

            {!hasStarted && (
              <button
                type="button"
                onClick={handlePlayClick}
                aria-label="Play Raudah WhatsApp launch film"
                className="group absolute inset-0 flex items-center justify-center bg-[#080A21]/20 transition-colors hover:bg-[#080A21]/30 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[#FF3B00]"
              >
                <span className="flex h-16 w-16 items-center justify-center rounded-full bg-white/95 text-[#2D3199] shadow-[0_12px_36px_rgba(8,10,33,0.4)] transition-transform duration-200 group-hover:scale-105 sm:h-20 sm:w-20">
                  <Play
                    className="ml-1 h-7 w-7 fill-[#2D3199] sm:h-8 sm:w-8"
                    aria-hidden="true"
                  />
                </span>
              </button>
            )}
          </div>
        </div>

        <div className="mt-7 flex flex-wrap items-center justify-center gap-3">
          {whatsappUrl ? (
            <a
              href={whatsappUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex min-h-11 items-center gap-2 rounded-xl bg-[#2D3199] px-5 py-2.5 text-sm font-bold text-white shadow-sm transition hover:bg-[#25297F]"
            >
              <MessageCircle className="h-4 w-4" aria-hidden="true" />
              Register on WhatsApp
            </a>
          ) : (
            <Link
              href="/packages"
              className="inline-flex min-h-11 items-center gap-2 rounded-xl bg-[#2D3199] px-5 py-2.5 text-sm font-bold text-white shadow-sm transition hover:bg-[#23277E]"
            >
              Explore Packages
              <ArrowRight className="h-4 w-4" aria-hidden="true" />
            </Link>
          )}

          {telegramUrl && (
            <a
              href={telegramUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex min-h-11 items-center gap-2 rounded-xl border border-slate-300 bg-white px-5 py-2.5 text-sm font-bold text-slate-700 transition hover:border-[#2D3199] hover:text-[#2D3199]"
            >
              <Send className="h-4 w-4" aria-hidden="true" />
              Also on Telegram
            </a>
          )}
        </div>

        {whatsappUrl && whatsappSandbox && /^join\s+/i.test(whatsappStartText) && (
          <p className="mt-3 text-center text-xs text-slate-500">
            First time on WhatsApp? Tap Send on{" "}
            <span className="font-mono font-semibold text-slate-700">
              {whatsappStartText}
            </span>
            , then reply <span className="font-semibold text-slate-700">Hi</span> to begin.
          </p>
        )}
      </div>
    </section>
  );
}
