import { publicContact } from "@/lib/publicContact";
import { useState } from "react";
import { Navbar } from "@/components/layout/Navbar";
import { Footer } from "@/components/layout/Footer";
import { Link, useSearch } from "wouter";
import { Button } from "@/components/ui/button";
import { Phone, Mail, MapPin, MessageCircle, Clock, Send, ArrowRight, CheckCircle2, AlertCircle } from "lucide-react";
import { SiFacebook, SiInstagram, SiX, SiYoutube } from "react-icons/si";
import { useQuery } from "@tanstack/react-query";
import { useToast } from "@/hooks/use-toast";

const HERO_IMG = "https://images.pexels.com/photos/34246939/pexels-photo-34246939.jpeg";

const SOCIAL_DEFS = [
  { key: "facebook",  icon: SiFacebook,  label: "Facebook",    color: "bg-[#1877F2]" },
  { key: "instagram", icon: SiInstagram, label: "Instagram",   color: "bg-gradient-to-br from-[#F58529] via-[#DD2A7B] to-[#8134AF]" },
  { key: "twitter",   icon: SiX,         label: "X / Twitter", color: "bg-black" },
  { key: "youtube",   icon: SiYoutube,   label: "YouTube",     color: "bg-[#FF0000]" },
];

type FormState = { name: string; email: string; phone: string; subject: string; message: string };

export default function Contact() {
  const { data: pub } = useQuery<Record<string, any>>({
    queryKey: ["public-settings"],
    queryFn: async () => {
      const r = await fetch("/api/public/settings");
      return r.ok ? r.json() : {};
    },
    staleTime: 60_000,
  });

  const ci      = pub?.contact_info  ?? {};
  const sl      = pub?.social_links  ?? {};
  const { phones, chats, email, address } = publicContact(ci);

  const socials = SOCIAL_DEFS.map(s => ({ ...s, href: sl[s.key] }))
    .filter(({ href }) => typeof href === "string" && /^https:\/\/[^\s/]+/i.test(href));

  const search = useSearch();
  const [form, setForm] = useState<FormState>(() => {
    const message =
      new URLSearchParams(search).get("flightEnquiry")?.slice(0, 350) || "";
    return {
      name: "", email: "", phone: "",
      subject: message ? "Flight Enquiry" : "General Enquiry",
      message,
    };
  });
  const { toast } = useToast();
  const [followUp, setFollowUp] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);

  const setF = (key: keyof FormState) => (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>) => {
    setSubmitError(null);
    setForm(f => ({ ...f, [key]: e.target.value }));
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (submitting) return;
    if (!form.name.trim() || !form.message.trim() || (!form.phone.trim() && !form.email.trim())) {
      setSubmitError("Enter your name, message and either a phone number or an email address.");
      return;
    }
    setSubmitError(null);
    setSubmitting(true);
    try {
      const res = await fetch("/api/contact", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: form.name,
          email: form.email || null,
          phone: form.phone.trim() || null,
          subject: form.subject,
          message: form.message,
        }),
      });
      const response = await res.json().catch(() => ({}));
      if (!res.ok || response?.success !== true) {
        const msg = response?.error || response?.message || "Could not send your message. Please try again.";
        setSubmitError(msg);
        toast({ title: "Message not sent", description: msg, variant: "destructive" });
        return;
      }
      // Avoid copying private form fields into a third-party URL.
      setFollowUp("https://wa.me/" + chats[0].digits);
    } catch {
      const msg = "Network error — could not send your message. Please check your connection and try again.";
      setSubmitError(msg);
      toast({ title: "Message not sent", description: msg, variant: "destructive" });
    } finally {
      setSubmitting(false);
    }
  };

  const METHODS = [
    ...phones.map(({ display }) => ({
      icon: Phone,
      label: "Call Us",
      value: display,
      sub: "Mon – Sat, 8am – 6pm",
      href: `tel:${display}`,
      color: "bg-[#EEF0FF]",
      iconColor: "text-[#2D3199]",
      accent: "#2D3199",
    })),
    ...chats.map(({ digits }) => ({
      icon: MessageCircle,
      label: "WhatsApp",
      value: `+${digits}`,
      sub: "Quick responses",
      href: `https://wa.me/${digits}`,
      color: "bg-[#F0FDF4]",
      iconColor: "text-[#25D366]",
      accent: "#25D366",
    })),
    {
      icon: Mail,
      label: "Email Us",
      value: email,
      sub: "Reply within 24 hours",
      href: `mailto:${email}`,
      color: "bg-[#FFF4F1]",
      iconColor: "text-[#FF3B00]",
      accent: "#FF3B00",
    },
    {
      icon: MapPin,
      label: "Visit Our Office",
      value: address,
      sub: "Walk-in welcome",
      href: `https://maps.google.com/?q=${encodeURIComponent(address)}`,
      color: "bg-[#F8F0FF]",
      iconColor: "text-[#8134AF]",
      accent: "#8134AF",
    },
  ];

  return (
    <div className="min-h-[100dvh] flex flex-col bg-white">

      {/* ── HERO ── */}
      <section className="relative min-h-[45svh] flex flex-col overflow-hidden bg-[#1C1F66]">
        <img src={HERO_IMG} alt="" aria-hidden
          className="absolute inset-0 w-full h-full object-cover opacity-25 pointer-events-none" />
        <div className="absolute inset-0 pointer-events-none"
          style={{ background: "linear-gradient(135deg, rgba(13,15,78,0.90) 0%, rgba(45,49,153,0.65) 100%)" }} />

        <Navbar />

        <div className="relative z-10 flex-1 flex items-center justify-center">
          <div className="container mx-auto px-4 pb-20 pt-28 text-center max-w-2xl md:px-8 md:pt-32">
            <span className="inline-flex items-center gap-2 py-1.5 px-4 rounded-full bg-white/10 backdrop-blur border border-white/20 text-white/90 text-xs font-semibold mb-6">
              <span className="w-2 h-2 rounded-full bg-[#FF3B00] inline-block" />
              We're Here to Help
            </span>
            <h1 className="text-4xl md:text-5xl font-black text-white leading-tight mb-5">
              Get in <span className="text-[#FF966B]">Touch</span>
            </h1>
            <p className="text-white/70 text-lg leading-relaxed">
              Whether you have questions about packages, need help with a booking, or want to
              join us as an agent — our team is ready to assist.
            </p>
          </div>
        </div>
      </section>

      {/* ── CONTACT METHODS ── */}
      <section className="py-20 bg-white">
        <div className="mx-auto max-w-7xl px-4 md:px-8">
          <div className={`grid grid-cols-1 sm:grid-cols-2 gap-5 max-w-5xl mx-auto ${METHODS.length === 4 ? "lg:grid-cols-4" : "lg:grid-cols-3"}`}>
            {METHODS.map((m) => (
              <a key={m.href} href={m.href}
                target={m.href.startsWith("http") ? "_blank" : undefined}
                rel={m.href.startsWith("http") ? "noopener noreferrer" : undefined}
                className="group flex flex-col gap-4 p-6 rounded-2xl border border-[#DCE3F0] hover:border-[#2D3199]/30 hover:-translate-y-1 hover:shadow-[0_8px_32px_rgba(45,49,153,0.12)] transition-all bg-white">
                <div className={`w-12 h-12 rounded-xl ${m.color} flex items-center justify-center`}>
                  <m.icon className={`w-5 h-5 ${m.iconColor}`} />
                </div>
                <div>
                  <p className="text-xs font-black text-[#94A3B8] uppercase tracking-widest mb-1">{m.label}</p>
                  <p className="text-sm font-bold text-[#0F172A] leading-snug group-hover:text-[#2D3199] transition-colors break-words">{m.value}</p>
                  <p className="text-xs text-[#94A3B8] mt-1">{m.sub}</p>
                </div>
              </a>
            ))}
          </div>
        </div>
      </section>

      {/* ── FORM + HOURS ── */}
      <section className="py-8 pb-24 bg-[#F8FAFC]">
        <div className="mx-auto max-w-7xl px-4 md:px-8">
          <div className="grid grid-cols-1 lg:grid-cols-3 gap-10 max-w-5xl mx-auto">

            {/* Form */}
            <div className="lg:col-span-2 bg-white rounded-3xl border border-[#DCE3F0] p-8">
              <div className="mb-8">
                <p className="text-[#2D3199] text-sm font-bold uppercase tracking-widest mb-1">Reach Out</p>
                <h2 className="text-2xl font-black text-[#0F172A]">Send Us a Message</h2>
                <p className="text-[#64748B] text-sm mt-1">Include a phone number or email so our team can reply.</p>
              </div>

              {followUp ? (
                <div className="flex flex-col items-center justify-center gap-4 py-16 text-center">
                  <div className="w-16 h-16 rounded-full bg-emerald-50 border border-emerald-200 flex items-center justify-center">
                    <CheckCircle2 className="w-8 h-8 text-emerald-500" />
                  </div>
                  <div>
                    <p className="text-lg font-black text-[#0F172A] mb-1">Message Sent!</p>
                    <p className="text-[#64748B] text-sm">Our team has received your enquiry. You can also chat with us directly.</p>
                    <a className="mt-3 inline-flex min-h-11 items-center font-semibold text-[#2D3199] underline" href={followUp} target="_blank" rel="noopener noreferrer">Open WhatsApp</a>
                  </div>
                  <Button onClick={() => { setFollowUp(""); setForm({ name: "", email: "", phone: "", subject: "General Enquiry", message: "" }); setSubmitError(null); }} variant="outline" className="rounded-xl border-[#DCE3F0]">
                    Send Another
                  </Button>
                </div>
              ) : (
                <form onSubmit={handleSubmit} className="space-y-4">
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                    <div>
                      <label className="text-xs font-bold text-[#64748B] uppercase tracking-wider block mb-1">Full Name *</label>
                      <input required value={form.name} onChange={setF("name")} placeholder="Alhaji Musa Abubakar"
                        className="w-full px-4 py-2.5 rounded-xl border border-[#DCE3F0] text-base md:text-sm text-[#0F172A] focus:outline-none focus:border-[#2D3199] focus:ring-2 focus:ring-[#2D3199]/10 transition-all" />
                    </div>
                    <div>
                      <label className="text-xs font-bold text-[#64748B] uppercase tracking-wider block mb-1">Phone Number</label>
                      <input value={form.phone} onChange={setF("phone")} placeholder="+234 800 000 0000" type="tel"
                        className="w-full px-4 py-2.5 rounded-xl border border-[#DCE3F0] text-base md:text-sm text-[#0F172A] focus:outline-none focus:border-[#2D3199] focus:ring-2 focus:ring-[#2D3199]/10 transition-all" />
                    </div>
                  </div>
                  <div>
                    <label className="text-xs font-bold text-[#64748B] uppercase tracking-wider block mb-1">Email Address</label>
                    <input value={form.email} onChange={setF("email")} placeholder="your@email.com" type="email"
                      className="w-full px-4 py-2.5 rounded-xl border border-[#DCE3F0] text-base md:text-sm text-[#0F172A] focus:outline-none focus:border-[#2D3199] focus:ring-2 focus:ring-[#2D3199]/10 transition-all" />
                  </div>
                  <div>
                    <label className="text-xs font-bold text-[#64748B] uppercase tracking-wider block mb-1">Subject *</label>
                    <select required value={form.subject} onChange={setF("subject")}
                      className="w-full px-4 py-2.5 rounded-xl border border-[#DCE3F0] text-base md:text-sm text-[#0F172A] bg-white focus:outline-none focus:border-[#2D3199] focus:ring-2 focus:ring-[#2D3199]/10 transition-all">
                      {["General Enquiry", "Flight Enquiry", "Hajj Package", "Umrah Package", "Visa Assistance", "Payment & Pricing", "Become an Agent", "Other"].map(s => (
                        <option key={s} value={s}>{s}</option>
                      ))}
                    </select>
                  </div>
                  <div>
                    <label className="text-xs font-bold text-[#64748B] uppercase tracking-wider block mb-1">Message *</label>
                    <textarea required value={form.message} onChange={setF("message")} rows={5}
                      placeholder="Assalamu Alaikum! I would like to enquire about…"
                      className="w-full px-4 py-2.5 rounded-xl border border-[#DCE3F0] text-base md:text-sm text-[#0F172A] focus:outline-none focus:border-[#2D3199] focus:ring-2 focus:ring-[#2D3199]/10 transition-all resize-none" />
                  </div>
                  {submitError && (
                    <div role="alert" className="flex items-start gap-2 rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700 font-medium">
                      <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
                      <span>{submitError}</span>
                    </div>
                  )}
                  <Button type="submit" disabled={submitting}
                    className="min-h-11 w-full bg-[#C42D00] hover:bg-[#D63200] text-white font-bold py-6 rounded-xl gap-2 shadow-[0_4px_20px_rgba(255,59,0,0.35)] hover:-translate-y-0.5 transition-all disabled:opacity-60">
                    <Send className="w-4 h-4" /> {submitting ? "Sending…" : "Send enquiry"}
                  </Button>
                  <p className="text-xs text-[#94A3B8] text-center">
                    You can open WhatsApp after sending your enquiry.
                  </p>
                </form>
              )}
            </div>

            {/* Sidebar */}
            <div className="space-y-6">

              {/* Office Hours */}
              <div className="bg-white rounded-2xl border border-[#DCE3F0] p-6">
                <div className="flex items-center gap-3 mb-5">
                  <div className="w-9 h-9 rounded-xl bg-[#EEF0FF] flex items-center justify-center">
                    <Clock className="w-4.5 h-4.5 text-[#2D3199]" />
                  </div>
                  <h3 className="font-black text-[#0F172A] text-sm">Office Hours</h3>
                </div>
                <div className="space-y-2.5">
                  {[
                    { days: "Monday – Friday", hours: "8:00 AM – 6:00 PM" },
                    { days: "Saturday",         hours: "9:00 AM – 4:00 PM" },
                    { days: "Sunday",            hours: "Closed" },
                  ].map((row) => (
                    <div key={row.days} className="flex items-center justify-between text-sm">
                      <span className="text-[#64748B] font-medium">{row.days}</span>
                      <span className={`font-bold ${row.hours === "Closed" ? "text-red-400" : "text-[#0F172A]"}`}>{row.hours}</span>
                    </div>
                  ))}
                </div>
                <div className="mt-4 pt-4 border-t border-[#F1F5F9]">
                  <p className="text-xs text-[#64748B]">
                    <span className="text-[#25D366] font-bold">WhatsApp</span> is available outside office hours for urgent queries.
                  </p>
                </div>
              </div>

              {/* Social Links */}
              {socials.length > 0 && <div className="bg-white rounded-2xl border border-[#DCE3F0] p-6">
                <h3 className="font-black text-[#0F172A] text-sm mb-4">Follow Us</h3>
                <div className="grid grid-cols-2 gap-3">
                  {socials.map(({ icon: Icon, label, href, color }) => (
                    <a key={label} href={href}
                      target="_blank"
                      rel="noopener noreferrer"
                      className={`flex items-center gap-2.5 px-3 py-2.5 rounded-xl ${color} text-white text-xs font-bold hover:opacity-90 hover:scale-[1.02] transition-all`}>
                      <Icon className="w-3.5 h-3.5 shrink-0" />
                      {label}
                    </a>
                  ))}
                </div>
              </div>}

              {/* Quick CTA */}
              <div className="rounded-2xl p-6 text-white"
                style={{ background: "linear-gradient(135deg, #2D3199 0%, #4C56B8 100%)" }}>
                <p className="font-black text-base mb-2">Ready to Book?</p>
                <p className="text-white/70 text-sm mb-5 leading-relaxed">
                  Browse our Hajj and Umrah packages and secure your spot today.
                </p>
                <Button asChild
                  className="min-h-11 w-full bg-[#C42D00] hover:bg-[#D63200] text-white font-bold rounded-xl gap-2">
                  <Link href="/packages" className="flex items-center gap-2">
                    View Packages <ArrowRight className="w-3.5 h-3.5" />
                  </Link>
                </Button>
              </div>
            </div>
          </div>
        </div>
      </section>

      <Footer />
    </div>
  );
}
