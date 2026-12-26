import { Link } from "wouter";
import makkah from "@/assets/images/hero-kaaba.webp";

export function AuthBrand() {
  return (
    <aside className="raudah-gradient relative hidden w-[45%] shrink-0 flex-col justify-between gap-16 p-12 text-white lg:flex">
      <img src={makkah} alt="" className="absolute inset-0 size-full object-cover opacity-45" />
      <div className="absolute inset-0 bg-gradient-to-t from-[#12145C] via-[#1C1F66]/50 to-[#12145C]/80" />
      <Link href="/" className="relative w-fit">
        <img src="/logo.png" alt="Raudah Travels & Tours" className="h-14 brightness-0 invert" />
      </Link>
      <div className="relative max-w-md">
        <span className="mb-6 block h-1 w-12 rounded-full bg-[#FF8149]" />
        <h2 className="text-4xl font-bold leading-tight text-white xl:text-5xl">Travel simply.<br /><span className="text-[#FFAB82]">Pray peacefully.</span></h2>
        <p className="mt-5 text-lg text-white/90">Manage your bookings, payments and travel documents in one place.</p>
      </div>
    </aside>
  );
}
