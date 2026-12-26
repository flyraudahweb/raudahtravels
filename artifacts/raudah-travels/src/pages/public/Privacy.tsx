import { Navbar } from "@/components/layout/Navbar";
import { Footer } from "@/components/layout/Footer";

export default function Privacy() {
  return (
    <div className="min-h-[100dvh] flex flex-col bg-white">
      <Navbar />
      <main className="mx-auto w-full max-w-4xl flex-1 px-4 pt-24 pb-14 md:px-8 md:pt-28">
        <h1 className="mb-8 border-b border-[#DCE3F0] pb-6 text-3xl font-bold tracking-tight text-[#1C1F66] md:text-4xl">Privacy Policy</h1>
        <div className="prose prose-slate max-w-none space-y-6 text-[#475569]">
          <p>At Raudah Travels &amp; Tours, your privacy is our priority. We are committed to protecting the personal information of our pilgrims and agents.</p>
          <h2 className="text-2xl font-bold text-[#0F172A] mt-8 mb-4">Information We Collect</h2>
          <p>We collect information necessary to process your Hajj and Umrah bookings, including passport details, contact information, and payment records.</p>
          <h2 className="text-2xl font-bold text-[#0F172A] mt-8 mb-4">How We Use Your Information</h2>
          <p>Your information is used strictly for visa processing, flight bookings, hotel reservations, and communication regarding your trip.</p>
          <h2 className="text-2xl font-bold text-[#0F172A] mt-8 mb-4">Data Protection</h2>
          <p>We implement robust security measures to ensure your data is safe and never shared with unauthorized third parties.</p>
        </div>
      </main>
      <Footer />
    </div>
  );
}
