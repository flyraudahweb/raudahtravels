import { Navbar } from "@/components/layout/Navbar";
import { Footer } from "@/components/layout/Footer";

export default function Privacy() {
  return (
    <div className="min-h-[100dvh] flex flex-col bg-white">
      <Navbar />
      <main className="mx-auto w-full max-w-4xl flex-1 px-4 pt-24 pb-14 md:px-8 md:pt-28">
        <h1 className="mb-8 border-b border-[#DCE3F0] pb-6 text-3xl font-bold tracking-tight text-[#1C1F66] md:text-4xl">Privacy Policy</h1>
        <div className="prose prose-slate max-w-none space-y-6 text-[#475569]">
          <p>Raudah Travels &amp; Tours uses your information to arrange travel, manage payments and help you with your booking. This notice covers our website and bookings made through WhatsApp or Telegram.</p>
          <h2 className="text-2xl font-bold text-[#0F172A] mt-8 mb-4">Information we use</h2>
          <p>We use your contact details, account information, travel dates, passenger names and special requests. Depending on your trip, we may also need a passport scan, photograph, visa documents, tickets and payment references. Please share only information needed for your booking.</p>
          <h2 className="text-2xl font-bold text-[#0F172A] mt-8 mb-4">Booking and document processing</h2>
          <p>We may use automated tools, including image recognition and AI services, to read passport details or payment slips. You can ask staff to check an incorrect result. A payment slip alone does not confirm payment.</p>
          <p>We share relevant details with staff, your booking agent and service providers who help arrange your travel, including airlines, hotels, visa processors and ground teams in Saudi Arabia. Our sign-in, payment, hosting, storage, email and messaging providers may process information outside Nigeria.</p>
          <h2 className="text-2xl font-bold text-[#0F172A] mt-8 mb-4">How long we keep information</h2>
          <p>For rejected, expired or cancelled chat registrations, temporary registration media becomes eligible for cleanup 30 days after the last update. Booking documents, messages, payment records and backup copies have separate retention periods. We may need to keep records to complete your trip, resolve a dispute or meet accounting and legal obligations.</p>
          <h2 className="text-2xl font-bold text-[#0F172A] mt-8 mb-4">Your choices and requests</h2>
          <p>To request access, correction or deletion, email <a href="mailto:contact@flyraudah.com.ng" className="font-semibold text-[#2D3199] underline break-all">contact@flyraudah.com.ng</a> with the subject “Privacy request”. Include your booking reference if available. We may need to verify your identity. Please leave passport scans, card numbers and PINs out of your email.</p>
          <p>Send <strong>STOP</strong> in your booking chat to pause automated booking reminders and broadcasts. You can still receive payment receipts and replies to your requests.</p>
        </div>
      </main>
      <Footer />
    </div>
  );
}
