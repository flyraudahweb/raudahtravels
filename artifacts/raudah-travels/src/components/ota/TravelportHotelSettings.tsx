import { useState } from "react";
import { Building2 } from "lucide-react";
import { ota, travelButton, travelInput } from "@/lib/ota";

export default function TravelportHotelSettings({
  settings,
  update,
}: {
  settings: any;
  update: (patch: Record<string, string | number | boolean>) => void;
}) {
  const [checking, setChecking] = useState(false);
  const [result, setResult] = useState("");
  const mode = settings.travelportMode === "live" ? "live" : "test";
  const credsSaved =
    mode === "live"
      ? Boolean(
          settings.travelportLiveClientId &&
            settings.travelportLiveClientSecretSet &&
            settings.travelportLiveUsername &&
            settings.travelportLivePasswordSet &&
            (settings.travelportLivePcc || settings.travelportLiveAccessGroup),
        )
      : Boolean(
          settings.travelportTestClientId &&
            settings.travelportTestClientSecretSet &&
            settings.travelportTestUsername &&
            settings.travelportTestPasswordSet &&
            (settings.travelportTestPcc || settings.travelportTestAccessGroup),
        );

  async function verify() {
    setChecking(true);
    setResult("");
    try {
      const data = await ota("/admin/suppliers/travelport/hotels/check", {
        mode,
      });
      setResult(
        `Connected to Travelport ${mode === "live" ? "production" : "pre-production"} Hotel API v11 (${data.openPropertiesSampled ?? 0} open Makkah properties sampled).`,
      );
    } catch (error) {
      setResult(
        error instanceof Error
          ? error.message
          : "Travelport hotel connection check failed.",
      );
    } finally {
      setChecking(false);
    }
  }

  return (
    <section
      id="ota-travelport-hotels"
      className="scroll-mt-24 space-y-5 rounded-2xl border border-indigo-100 bg-white p-6"
    >
      <div className="flex items-start gap-3">
        <Building2 className="mt-1 text-[#2D3199]" size={21} />
        <div>
          <h2 className="text-lg font-bold text-[#1C1F66]">
            Travelport Hotels (JSON Hotel API v11)
          </h2>
          <p className="mt-1 text-sm text-slate-600">
            Reuses your saved Travelport{" "}
            <strong>
              {mode === "live" ? "Production" : "Pre-Production (test)"}
            </strong>{" "}
            credentials from{" "}
            <a
              href="#ota-flight-suppliers"
              className="font-semibold text-[#2D3199] underline"
            >
              Flight suppliers
            </a>
            . Can run alone or alongside N hotels.
          </p>
        </div>
      </div>

      <div className="grid gap-4 sm:grid-cols-2">
        <div className="rounded-xl border border-slate-200 bg-slate-50 px-4 py-3 text-sm">
          <div className="font-semibold text-slate-800">
            Shared Travelport Credentials
          </div>
          <div className="mt-1 text-slate-600">
            Environment:{" "}
            <strong>{mode === "live" ? "Production" : "Pre-Production"}</strong>{" "}
            ·{" "}
            {credsSaved ? (
              <span className="font-semibold text-emerald-700">Ready</span>
            ) : (
              <span className="font-semibold text-amber-700">
                Save credentials in Flight suppliers first
              </span>
            )}
          </div>
        </div>
        <label className="text-sm font-semibold">
          Travelport hotel markup (%)
          <input
            type="number"
            min={0}
            max={50}
            step="0.01"
            className={`${travelInput} mt-1`}
            value={settings.travelportHotelMarkupPercent ?? 10}
            onChange={(e) =>
              update({ travelportHotelMarkupPercent: Number(e.target.value) })
            }
          />
        </label>
      </div>

      <div className="flex flex-wrap items-center gap-5 text-sm font-semibold">
        <label className="flex items-center gap-2">
          <input
            type="checkbox"
            checked={Boolean(settings.travelportHotelsEnabled)}
            onChange={(e) =>
              update(
                e.target.checked
                  ? { travelportHotelsEnabled: true }
                  : {
                      travelportHotelsEnabled: false,
                      travelportHotelSalesEnabled: false,
                    },
              )
            }
          />
          Use Travelport for website hotel search
        </label>
        <label className="flex items-center gap-2">
          <input
            type="checkbox"
            disabled={!settings.travelportHotelsEnabled}
            checked={Boolean(settings.travelportHotelSalesEnabled)}
            onChange={(e) =>
              update({ travelportHotelSalesEnabled: e.target.checked })
            }
          />
          Accept Travelport hotel payments
        </label>
      </div>

      <div className="flex flex-wrap items-center gap-3">
        <button
          type="button"
          className={travelButton}
          onClick={verify}
          disabled={checking || !credsSaved}
        >
          {checking ? "Checking…" : "Test Travelport hotel search"}
        </button>
        <p className="text-sm text-slate-600" role="status">
          {result}
        </p>
      </div>
    </section>
  );
}
