import { useState, useEffect } from "react";
import { useClerk } from "@clerk/react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { getGetProfileQueryKey } from "@workspace/api-client-react";
import { PhoneCall } from "lucide-react";

export async function supportRequest(
  path: string,
  body?: unknown,
  method = body ? "POST" : "GET",
) {
  const response = await fetch("/api/package-followups" + path, {
    method,
    credentials: "include",
    cache: "no-store",
    ...(body
      ? {
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        }
      : {}),
  });
  const data = await response.json().catch(() => null);
  if (!response.ok)
    throw new Error(
      data?.error ||
        (response.status === 429
          ? "Please wait before requesting another call."
          : "Could not connect to support. Please try again."),
    );
  return data;
}
export function useFollowups() {
  return (
    useQuery({
      queryKey: ["package-followups", "config"],
      queryFn: () => supportRequest("/config"),
      staleTime: 300000,
      retry: false,
    }).data?.enabled === true
  );
}

const input =
  "min-h-12 w-full rounded-xl border border-slate-300 bg-white px-3 text-base text-slate-900";
const submit =
  "min-h-11 rounded-xl bg-[#2D3199] px-5 font-bold text-white disabled:opacity-60";
const numberHelp = "Include your country code, for example +234 803 000 0000.";

export function CompletePhone() {
  const [phone, setPhone] = useState("");
  const [detected, setDetected] = useState("");
  useEffect(() => {
    let current = true;
    const value = phone.replace(/[ ()-]/g, "").replace(/^00/, "+");
    setDetected("");
    if (!/^\+?\d{6,15}$/.test(value)) return;
    void import("libphonenumber-js")
      .then(({ parsePhoneNumberFromString: parse }) => {
        if (!current) return;
        const local = parse(value, "NG");
        const number = local?.isValid()
          ? local
          : /^[1-9]/.test(value)
            ? parse("+" + value)
            : undefined;
        if (number?.isValid()) setDetected(number.formatInternational());
      })
      .catch(() => {}); // Formatting is optional. The API validates every submission.
    return () => {
      current = false;
    };
  }, [phone]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const qc = useQueryClient();
  const { signOut } = useClerk();
  return (
    <main className="grid min-h-screen place-items-center bg-[#F0F2FF] p-5">
      <form
        className="w-full max-w-md space-y-5 rounded-3xl border bg-white p-6 text-[#1C1F66] shadow-sm sm:p-8"
        onSubmit={async (e) => {
          e.preventDefault();
          if (busy) return;
          setBusy(true);
          setError("");
          try {
            const response = await fetch("/api/auth/profile", {
              method: "PUT",
              credentials: "include",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ phone }),
            });
            if (!response.ok)
              throw new Error(
                (await response.json()).error || "Check your phone number.",
              );
            await qc.invalidateQueries({ queryKey: getGetProfileQueryKey() });
          } catch (err) {
            setError(err instanceof Error ? err.message : "Please try again.");
          } finally {
            setBusy(false);
          }
        }}
      >
        <img src="/logo.png" alt="Raudah" className="h-12" />
        <h1 className="text-2xl font-black">Finish setting up your account</h1>
        <label className="block font-bold">
          Phone number
          <input
            className={input + " mt-2"}
            required
            autoComplete="tel"
            type="tel"
            maxLength={36}
            value={phone}
            onChange={(e) => setPhone(e.target.value)}
          />
          <span
            aria-live="polite"
            className="mt-1 block text-sm font-normal text-slate-600"
          >
            {detected || "Local or international number"}
          </span>
        </label>
        {error && (
          <p role="alert" className="text-sm text-red-700">
            {error}
          </p>
        )}
        <button disabled={busy} className={submit + " w-full"}>
          {busy ? "Saving…" : "Continue"}
        </button>
        <button
          type="button"
          className="w-full text-sm font-bold"
          onClick={() => signOut({ redirectUrl: "/" })}
        >
          Sign out
        </button>
      </form>
    </main>
  );
}

export function BookingHelp({
  packageId,
  step,
}: {
  packageId?: string;
  step?: number;
}) {
  const enabled = useFollowups();
  const [phone, setPhone] = useState("");
  const [sent, setSent] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const guest = step === undefined;
  useEffect(() => {
    if (!enabled || step === undefined) return;
    let current = true;
    supportRequest("/progress", { packageId, step: step + 1 })
      .then((data) => {
        if (current) setSent(!!data?.saved);
      })
      .catch(() => {});
    return () => {
      current = false;
    };
  }, [enabled, packageId, step]);
  if (!enabled) return null;
  async function request() {
    setBusy(true);
    setError("");
    try {
      if (guest)
        await supportRequest("/callback", {
          packageId,
          phone,
          consent: true,
          reason: packageId ? "package" : "signup",
        });
      else
        await supportRequest("/progress", {
          packageId,
          step: step! + 1,
          consent: !sent,
        });
      setSent(!sent);
      setPhone("");
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <details className="my-4 rounded-2xl border border-indigo-100 bg-indigo-50/60 p-4 text-sm text-[#1C1F66]">
      <summary className="cursor-pointer font-bold">
        <PhoneCall aria-hidden className="mr-2 inline size-4" />
        {sent
          ? "Callback requested"
          : packageId
            ? "Need help booking?"
            : "Need help creating an account?"}
      </summary>
      <div className="mt-3 space-y-3">
        <p>
          {sent
            ? guest
              ? "Our team can now call you about your request."
              : "Support can call your profile number if you pause for 30 minutes."
            : guest
              ? "Enter your number to request a call from Raudah support."
              : "Allow support to call your profile number if you pause for 30 minutes. We’ll share your last booking step."}
        </p>
        {guest && !sent && (
          <label className="block">
            Your phone number
            <input
              type="tel"
              autoComplete="tel"
              className={input + " my-1"}
              maxLength={36}
              value={phone}
              onChange={(e) => setPhone(e.target.value)}
            />
            {numberHelp}
          </label>
        )}
        {error && (
          <p role="alert" className="text-red-700">
            {error}
          </p>
        )}
        {(!sent || !guest) && (
          <button
            type="button"
            className={submit}
            onClick={request}
            disabled={busy || (guest && !phone.trim())}
          >
            {busy
              ? "Saving…"
              : sent
                ? "Cancel my booking callbacks"
                : "Request a call"}
          </button>
        )}
      </div>
    </details>
  );
}
