import { Navbar } from "@/components/layout/Navbar";
import { Footer } from "@/components/layout/Footer";

export default function FAQ() {
  const faqs = [
    { q: "What is included in the Hajj/Umrah packages?", a: "Our packages typically include visa processing, return flights, hotel accommodation in Makkah and Madinah, ground transportation, and guided ziyarah." },
    { q: "How do I secure my booking?", a: "Choose a package and review the amount due before paying. Online checkout requires the full outstanding balance." },
    { q: "Are you licensed by NAHCON?", a: "Please contact our Kano team for current licence details for your travel season. You can also check with the National Hajj Commission of Nigeria (NAHCON)." },
    { q: "Can I pay in installments?", a: "Contact the Raudah team to ask about payment plans for your package before you book." },
  ];

  return (
    <div className="min-h-[100dvh] flex flex-col bg-white">
      <Navbar />
      <main className="mx-auto w-full max-w-4xl flex-1 px-4 pt-24 pb-14 md:px-8 md:pt-28">
        <h1 className="mb-8 border-b border-[#DCE3F0] pb-6 text-3xl font-bold tracking-tight text-[#1C1F66] md:text-4xl">Frequently Asked Questions</h1>
        <div className="space-y-6">
          {faqs.map((faq, idx) => (
            <div key={idx} className="p-6 rounded-2xl bg-[#F8F9FF] border border-[#DCE3F0]">
              <h3 className="text-lg font-bold text-[#0F172A] mb-2">{faq.q}</h3>
              <p className="text-[#475569] leading-relaxed">{faq.a}</p>
            </div>
          ))}
        </div>
      </main>
      <Footer />
    </div>
  );
}
