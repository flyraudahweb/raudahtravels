import { useState } from "react";
import { Globe2, MapPin, Plane, Plug } from "lucide-react";
import { ota, travelInput } from "@/lib/ota";
import { providerDisplay } from "@/lib/providerDisplay";

type SupplierSettings = {
  mode: "test" | "live";
  primaryFlightsEnabled: boolean;
  bilalFlightsEnabled: boolean;
  bilalMode: "inherit" | "test" | "live";
  bilalSalesEnabled: boolean;
  bilalAirports: string[];
  bilalTestToken: string;
  bilalLiveToken: string;
  bilalTestTokenSet: boolean;
  bilalLiveTokenSet: boolean;
  nuiteeFlightsEnabled: boolean;
  nuiteeFlightSalesEnabled: boolean;
  nuiteeFlightMode: "test" | "live";
  nuiteeFlightMarkupPercent: number;
  nuiteeTestTokenSet: boolean;
  nuiteeLiveTokenSet: boolean;
  travelportFlightsEnabled: boolean;
  travelportSalesEnabled: boolean;
  travelportHotelsEnabled?: boolean;
  travelportHotelSalesEnabled?: boolean;
  travelportHotelMarkupPercent?: number;
  travelportMode: "test" | "live";
  travelportMarkupPercent: number;
  travelportContentSources: ("GDS" | "NDC")[];
  travelportTestClientId: string;
  travelportTestClientSecret: string;
  travelportTestClientSecretSet: boolean;
  travelportTestUsername: string;
  travelportTestPassword: string;
  travelportTestPasswordSet: boolean;
  travelportTestPcc: string;
  travelportTestAccessGroup: string;
  travelportLiveClientId: string;
  travelportLiveClientSecret: string;
  travelportLiveClientSecretSet: boolean;
  travelportLiveUsername: string;
  travelportLivePassword: string;
  travelportLivePasswordSet: boolean;
  travelportLivePcc: string;
  travelportLiveAccessGroup: string;
};

export default function FlightSupplierSettings({
  settings,
  update,
}: {
  settings: SupplierSettings;
  update: (patch: Partial<SupplierSettings>) => void;
}) {
  const [checking, setChecking] = useState(false);
  const [checkingN, setCheckingN] = useState(false);
  const [checkingTp, setCheckingTp] = useState(false);
  const [nResult, setNResult] = useState<{ mode: string; message: string }>();
  const [tpResult, setTpResult] = useState<{
    mode: "test" | "live";
    ok: boolean;
    message: string;
  }>();
  const [result, setResult] = useState<{
    mode: SupplierSettings["mode"];
    message: string;
  }>();
  const mode =
    settings.bilalMode === "inherit" ? settings.mode : settings.bilalMode;
  const sandbox = mode === "test";
  const hasSavedKey = sandbox
    ? settings.bilalTestTokenSet
    : settings.bilalLiveTokenSet;
  const nMode = settings.nuiteeFlightMode;
  const nKeySaved =
    nMode === "live"
      ? settings.nuiteeLiveTokenSet
      : settings.nuiteeTestTokenSet;
  const tpMode: "test" | "live" =
    settings.travelportMode === "live" ? "live" : "test";
  const tpLive = tpMode === "live";
  const tpEnvLabel = tpLive ? "Production" : "Pre-Production";
  const tpSources: ("GDS" | "NDC")[] = settings.travelportContentSources?.length
    ? settings.travelportContentSources
    : ["GDS", "NDC"];
  const tpClientIdKey = tpLive
    ? "travelportLiveClientId"
    : "travelportTestClientId";
  const tpClientSecretKey = tpLive
    ? "travelportLiveClientSecret"
    : "travelportTestClientSecret";
  const tpClientSecretSetKey = tpLive
    ? "travelportLiveClientSecretSet"
    : "travelportTestClientSecretSet";
  const tpUsernameKey = tpLive
    ? "travelportLiveUsername"
    : "travelportTestUsername";
  const tpPasswordKey = tpLive
    ? "travelportLivePassword"
    : "travelportTestPassword";
  const tpPasswordSetKey = tpLive
    ? "travelportLivePasswordSet"
    : "travelportTestPasswordSet";
  const tpPccKey = tpLive ? "travelportLivePcc" : "travelportTestPcc";
  const tpAccessGroupKey = tpLive
    ? "travelportLiveAccessGroup"
    : "travelportTestAccessGroup";
  const tpHasSavedCreds = Boolean(
    settings[tpClientIdKey]?.trim() &&
      settings[tpClientSecretSetKey] &&
      settings[tpUsernameKey]?.trim() &&
      settings[tpPasswordSetKey] &&
      (settings[tpPccKey]?.trim() || settings[tpAccessGroupKey]?.trim()),
  );
  const tpHasUnsavedSecret = Boolean(
    settings[tpClientSecretKey] || settings[tpPasswordKey],
  );
  function toggleTpSource(source: "GDS" | "NDC", checked: boolean) {
    if (checked) {
      const next = (["GDS", "NDC"] as const).filter(
        (item) => item === source || tpSources.includes(item),
      );
      update({ travelportContentSources: next });
      return;
    }
    if (tpSources.length <= 1) return;
    update({
      travelportContentSources: tpSources.filter((item) => item !== source),
    });
  }
  async function checkTp() {
    setCheckingTp(true);
    setTpResult(undefined);
    try {
      const data = await ota<{
        ok?: boolean;
        mode?: "test" | "live";
        offersFound?: number;
      }>("/admin/suppliers/travelport/check", { mode: tpMode });
      const envName = tpMode === "live" ? "production" : "pre-production";
      const count =
        typeof data?.offersFound === "number" ? data.offersFound : 0;
      setTpResult({
        mode: tpMode,
        ok: true,
        message: `Connected to Travelport ${envName} — ${count} ${count === 1 ? "offer" : "offers"} found`,
      });
    } catch (error) {
      setTpResult({
        mode: tpMode,
        ok: false,
        message:
          error instanceof Error
            ? providerDisplay(error.message, true)
            : "Connection check failed.",
      });
    } finally {
      setCheckingTp(false);
    }
  }
  async function checkN() {
    setCheckingN(true);
    setNResult(undefined);
    try {
      await ota("/admin/suppliers/nuitee/flights/check", { mode: nMode });
      setNResult({
        mode: nMode,
        message: "N accepted a flight search in this environment.",
      });
    } catch (error) {
      setNResult({
        mode: nMode,
        message:
          error instanceof Error
            ? providerDisplay(error.message, true)
            : "Connection check failed.",
      });
    } finally {
      setCheckingN(false);
    }
  }
  async function check() {
    setChecking(true);
    setResult(undefined);
    try {
      await ota("/admin/suppliers/bilalsadasub/check", { mode });
      setResult({
        mode,
        message: "The saved key was accepted for airport lookup.",
      });
    } catch (error) {
      setResult({
        mode,
        message:
          error instanceof Error
            ? providerDisplay(error.message, true)
            : "Connection check failed.",
      });
    } finally {
      setChecking(false);
    }
  }
  return (
    <section
      id="ota-flight-suppliers"
      className="scroll-mt-24 space-y-4 rounded-2xl border bg-white p-5 sm:p-6"
    >
      <h2 className="text-lg font-bold text-[#1C1F66]">Flight suppliers</h2>
      <div className="grid gap-4 lg:grid-cols-2">
        <article className="space-y-4 rounded-xl border border-slate-200 p-4">
          <div className="flex items-start gap-3">
            <Globe2
              className="mt-0.5 size-5 shrink-0 text-[#2D3199]"
              aria-hidden="true"
            />
            <div>
              <h3 className="font-semibold">Api Provider</h3>
              <p className="mt-1 text-sm text-slate-600">
                Flight search and online checkout. Manage keys and webhooks
                below.
              </p>
            </div>
          </div>
          <label className="flex items-start gap-2 text-sm font-semibold">
            <input
              type="checkbox"
              className="mt-0.5 accent-primary"
              checked={settings.primaryFlightsEnabled}
              onChange={(event) =>
                update({ primaryFlightsEnabled: event.target.checked })
              }
            />
            Enable flights from Api Provider
          </label>
          <p className="text-xs text-slate-600">
            Saved bookings stay available for servicing when new flight sales
            are paused.
          </p>
        </article>
        <article className="space-y-4 rounded-xl border border-indigo-100 bg-[#F7F8FF] p-4">
          <div className="flex items-start gap-3">
            <MapPin
              className="mt-0.5 size-5 shrink-0 text-[#2D3199]"
              aria-hidden="true"
            />
            <div>
              <h3 className="font-semibold">B</h3>
              <p className="mt-1 text-xs font-semibold text-indigo-800">
                Fare search and enquiries
              </p>
              <p className="mt-1 text-sm text-slate-600">
                Estimated fares for one-way flights within Nigeria. Travellers
                can contact Raudah to confirm a fare.
              </p>
            </div>
          </div>
          <label className="flex items-start gap-2 text-sm font-semibold">
            <input
              type="checkbox"
              className="mt-0.5 accent-primary"
              checked={settings.bilalFlightsEnabled}
              onChange={(event) =>
                update(
                  event.target.checked
                    ? { bilalFlightsEnabled: true }
                    : { bilalFlightsEnabled: false, bilalSalesEnabled: false },
                )
              }
            />
            Use domestic fares when configured
          </label>
          <label className="block text-sm font-medium">
            B mode
            <select
              className={`${travelInput} mt-1`}
              value={settings.bilalMode}
              onChange={(event) =>
                update({
                  bilalMode: event.target
                    .value as SupplierSettings["bilalMode"],
                })
              }
            >
              <option value="inherit">Follow main OTA mode</option>
              <option value="test">Sandbox</option>
              <option value="live">Live</option>
            </select>
          </label>
          <label className="flex items-start gap-2 text-sm font-semibold">
            <input
              type="checkbox"
              className="mt-0.5 accent-primary"
              checked={settings.bilalSalesEnabled}
              disabled={!settings.bilalFlightsEnabled}
              onChange={(event) =>
                update({ bilalSalesEnabled: event.target.checked })
              }
            />
            Enable B online sales
          </label>
          {settings.bilalFlightsEnabled && !hasSavedKey && (
            <p className="text-xs text-slate-600">
              Save a {sandbox ? "sandbox" : "live"} key to activate domestic
              fare search in this mode.
            </p>
          )}
          <p className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-900">
            Online checkout is available for eligible one-way nonstop fares when
            enabled. Paystack must use a matching environment.
          </p>
          <label className="block text-sm font-medium">
            Domestic airport codes
            <input
              className={`${travelInput} mt-1`}
              defaultValue={settings.bilalAirports.join(", ")}
              onChange={(event) =>
                update({
                  bilalAirports: event.target.value
                    .toUpperCase()
                    .split(/[\s,]+/)
                    .filter(Boolean),
                })
              }
            />
            <span className="mt-1 block text-xs font-normal text-slate-600">
              Enter at least two IATA codes separated by commas.
            </span>
          </label>
          <div className="grid gap-3 sm:grid-cols-2">
            {(
              [
                ["bilalTestToken", "Sandbox"],
                ["bilalLiveToken", "Live"],
              ] as const
            ).map(([key, label]) => (
              <label className="block text-sm font-medium" key={key}>
                {label} API key
                <input
                  className={`${travelInput} mt-1`}
                  type="password"
                  autoComplete="new-password"
                  value={settings[key]}
                  placeholder={
                    settings[`${key}Set`] ? "Key saved" : "Enter key"
                  }
                  onChange={(event) => update({ [key]: event.target.value })}
                />
              </label>
            ))}
          </div>
          <button
            type="button"
            disabled={!hasSavedKey || checking}
            className="inline-flex min-h-10 items-center gap-2 rounded-lg border border-indigo-200 bg-white px-3 text-sm font-semibold text-[#2D3199] hover:border-indigo-400 disabled:opacity-50"
            onClick={() => void check()}
          >
            <Plug size={16} aria-hidden="true" />{" "}
            {checking
              ? "Checking…"
              : `Check saved ${sandbox ? "sandbox" : "live"} key`}
          </button>
          {result?.mode === mode && (
            <p role="status" className="text-sm text-slate-700">
              {result.message}
            </p>
          )}
        </article>
        <article className="space-y-4 rounded-xl border border-slate-200 p-4">
          <div>
            <h3 className="font-semibold">N</h3>
            <p className="mt-1 text-sm text-slate-600">
              Domestic and international flights. Its mode and sales controls
              are independent of hotels.
            </p>
            <a
              href="#ota-nuitee"
              className="mt-1 inline-block text-sm font-medium text-indigo-700"
            >
              Manage N API keys
            </a>
          </div>
          <label className="block text-sm font-medium">
            N flight mode
            <select
              className={`${travelInput} mt-1`}
              value={nMode}
              onChange={(e) => {
                setNResult(undefined);
                update({
                  nuiteeFlightMode: e.target
                    .value as SupplierSettings["nuiteeFlightMode"],
                  nuiteeFlightSalesEnabled: false,
                });
              }}
            >
              <option value="test">Sandbox</option>
              <option value="live">Production</option>
            </select>
          </label>
          <label className="flex items-center gap-2 text-sm font-semibold">
            <input
              type="checkbox"
              checked={settings.nuiteeFlightsEnabled}
              onChange={(e) =>
                update(
                  e.target.checked
                    ? { nuiteeFlightsEnabled: true }
                    : {
                        nuiteeFlightsEnabled: false,
                        nuiteeFlightSalesEnabled: false,
                      },
                )
              }
            />
            Enable N flight search
          </label>
          <label className="flex items-center gap-2 text-sm font-semibold">
            <input
              type="checkbox"
              disabled={!settings.nuiteeFlightsEnabled}
              checked={settings.nuiteeFlightSalesEnabled}
              onChange={(e) =>
                update({ nuiteeFlightSalesEnabled: e.target.checked })
              }
            />
            Enable N online flight sales
          </label>
          <label className="block text-sm font-medium">
            N flight markup (%)
            <input
              type="number"
              min={0}
              max={50}
              step="0.01"
              className={`${travelInput} mt-1`}
              value={settings.nuiteeFlightMarkupPercent}
              onChange={(e) =>
                update({ nuiteeFlightMarkupPercent: Number(e.target.value) })
              }
            />
          </label>
          <button
            type="button"
            disabled={!nKeySaved || checkingN}
            onClick={() => void checkN()}
            className="inline-flex min-h-10 items-center gap-2 rounded-lg border border-indigo-200 bg-white px-3 text-sm font-semibold text-[#2D3199] disabled:opacity-50"
          >
            <Plug size={16} aria-hidden="true" />
            {checkingN ? "Checking…" : "Check N flight connection"}
          </button>
          {nResult?.mode === nMode && (
            <p role="status" className="text-sm text-slate-700">
              {nResult.message}
            </p>
          )}
        </article>
        <article className="space-y-4 rounded-xl border border-indigo-100 bg-[#F7F8FF] p-4">
          <div className="flex items-start gap-3">
            <Plane
              className="mt-0.5 size-5 shrink-0 text-[#2D3199]"
              aria-hidden="true"
            />
            <div>
              <h3 className="font-semibold text-[#1C1F66]">
                Travelport (JSON Air API v11)
              </h3>
              <p className="mt-1 text-sm text-slate-600">
                Global GDS and NDC flight search, AirPrice verification, and
                Workbench booking via Travelport JSON Air API v11.
              </p>
            </div>
          </div>
          <div className="grid gap-3 sm:grid-cols-2">
            <label className="block text-sm font-medium">
              Travelport environment
              <select
                className={`${travelInput} mt-1`}
                value={tpMode}
                onChange={(event) => {
                  setTpResult(undefined);
                  update({
                    travelportMode: event.target
                      .value as SupplierSettings["travelportMode"],
                    travelportSalesEnabled: false,
                    travelportHotelSalesEnabled: false,
                  });
                }}
              >
                <option value="test">Pre-Production (test)</option>
                <option value="live">Production (live)</option>
              </select>
            </label>
            <label className="block text-sm font-medium">
              Travelport markup (%)
              <input
                type="number"
                min={0}
                max={50}
                step="0.01"
                className={`${travelInput} mt-1`}
                value={settings.travelportMarkupPercent ?? 10}
                onChange={(event) =>
                  update({
                    travelportMarkupPercent: Number(event.target.value),
                  })
                }
              />
            </label>
          </div>
          <div className="space-y-2">
            <label className="flex items-start gap-2 text-sm font-semibold">
              <input
                type="checkbox"
                className="mt-0.5 accent-primary"
                checked={Boolean(settings.travelportFlightsEnabled)}
                onChange={(event) =>
                  update(
                    event.target.checked
                      ? { travelportFlightsEnabled: true }
                      : {
                          travelportFlightsEnabled: false,
                          travelportSalesEnabled: false,
                        },
                  )
                }
              />
              Enable Travelport flight search
            </label>
            <label className="flex items-start gap-2 text-sm font-semibold">
              <input
                type="checkbox"
                className="mt-0.5 accent-primary"
                disabled={!settings.travelportFlightsEnabled}
                checked={Boolean(settings.travelportSalesEnabled)}
                onChange={(event) =>
                  update({ travelportSalesEnabled: event.target.checked })
                }
              />
              Enable Travelport online sales
            </label>
          </div>
          <fieldset className="space-y-2">
            <legend className="text-sm font-medium text-slate-900">
              Content sources
            </legend>
            <div className="flex flex-wrap gap-5">
              {(["GDS", "NDC"] as const).map((source) => {
                const checked = tpSources.includes(source);
                return (
                  <label
                    key={source}
                    className="flex items-center gap-2 text-sm font-semibold"
                  >
                    <input
                      type="checkbox"
                      className="accent-primary"
                      checked={checked}
                      disabled={checked && tpSources.length <= 1}
                      onChange={(event) =>
                        toggleTpSource(source, event.target.checked)
                      }
                    />
                    {source}
                  </label>
                );
              })}
            </div>
            <p className="text-xs text-slate-600">
              Keep at least one content source selected.
            </p>
          </fieldset>
          <div className="space-y-3 rounded-xl border border-indigo-100 bg-white p-3.5">
            <p className="text-xs font-bold uppercase tracking-wide text-[#2D3199]">
              {tpEnvLabel} credentials
            </p>
            <div className="grid gap-3 sm:grid-cols-2">
              <label className="block text-sm font-medium">
                Client ID
                <input
                  type="text"
                  autoComplete="off"
                  className={`${travelInput} mt-1`}
                  value={settings[tpClientIdKey] ?? ""}
                  placeholder="OAuth Client ID"
                  onChange={(event) => {
                    setTpResult(undefined);
                    update({ [tpClientIdKey]: event.target.value });
                  }}
                />
              </label>
              <label className="block text-sm font-medium">
                <span className="inline-flex items-center gap-2">
                  Client Secret
                  {settings[tpClientSecretKey] ? (
                    <span className="rounded-full bg-amber-50 px-2 py-0.5 text-xs font-medium text-amber-800">
                      Unsaved
                    </span>
                  ) : settings[tpClientSecretSetKey] ? (
                    <span className="rounded-full bg-emerald-50 px-2 py-0.5 text-xs font-medium text-emerald-700">
                      Saved
                    </span>
                  ) : null}
                </span>
                <input
                  type="password"
                  autoComplete="new-password"
                  className={`${travelInput} mt-1`}
                  value={settings[tpClientSecretKey] ?? ""}
                  placeholder={
                    settings[tpClientSecretSetKey]
                      ? "Saved · enter to replace"
                      : "Enter client secret"
                  }
                  onChange={(event) => {
                    setTpResult(undefined);
                    update({ [tpClientSecretKey]: event.target.value });
                  }}
                />
              </label>
              <label className="block text-sm font-medium">
                Username
                <input
                  type="text"
                  autoComplete="off"
                  className={`${travelInput} mt-1`}
                  value={settings[tpUsernameKey] ?? ""}
                  placeholder="e.g. TP77215479"
                  onChange={(event) => {
                    setTpResult(undefined);
                    update({ [tpUsernameKey]: event.target.value });
                  }}
                />
              </label>
              <label className="block text-sm font-medium">
                <span className="inline-flex items-center gap-2">
                  Password
                  {settings[tpPasswordKey] ? (
                    <span className="rounded-full bg-amber-50 px-2 py-0.5 text-xs font-medium text-amber-800">
                      Unsaved
                    </span>
                  ) : settings[tpPasswordSetKey] ? (
                    <span className="rounded-full bg-emerald-50 px-2 py-0.5 text-xs font-medium text-emerald-700">
                      Saved
                    </span>
                  ) : null}
                </span>
                <input
                  type="password"
                  autoComplete="new-password"
                  className={`${travelInput} mt-1`}
                  value={settings[tpPasswordKey] ?? ""}
                  placeholder={
                    settings[tpPasswordSetKey]
                      ? "Saved · enter to replace"
                      : "Enter password"
                  }
                  onChange={(event) => {
                    setTpResult(undefined);
                    update({ [tpPasswordKey]: event.target.value });
                  }}
                />
              </label>
              <label className="block text-sm font-medium">
                PCC (TVP-PCC-Core)
                <input
                  type="text"
                  autoComplete="off"
                  className={`${travelInput} mt-1`}
                  value={settings[tpPccKey] ?? ""}
                  placeholder="e.g. 7K99_1G"
                  onChange={(event) => {
                    setTpResult(undefined);
                    update({ [tpPccKey]: event.target.value });
                  }}
                />
              </label>
              <label className="block text-sm font-medium">
                Access Group UUID
                <input
                  type="text"
                  autoComplete="off"
                  className={`${travelInput} mt-1`}
                  value={settings[tpAccessGroupKey] ?? ""}
                  placeholder="Optional · overrides PCC if set"
                  onChange={(event) => {
                    setTpResult(undefined);
                    update({ [tpAccessGroupKey]: event.target.value });
                  }}
                />
              </label>
            </div>
          </div>
          {settings.travelportFlightsEnabled && !tpHasSavedCreds && (
            <p className="text-xs text-slate-600">
              Save {tpEnvLabel.toLowerCase()} Client ID, Client Secret,
              Username, Password, and PCC (or Access Group UUID) to activate
              Travelport flight search in this environment.
            </p>
          )}
          {tpHasUnsavedSecret && (
            <p className="text-xs text-amber-800">
              Save settings before checking newly entered Travelport
              credentials.
            </p>
          )}
          <button
            type="button"
            disabled={!tpHasSavedCreds || tpHasUnsavedSecret || checkingTp}
            onClick={() => void checkTp()}
            className="inline-flex min-h-10 items-center gap-2 rounded-lg border border-indigo-200 bg-white px-3 text-sm font-semibold text-[#2D3199] hover:border-indigo-400 disabled:opacity-50"
          >
            <Plug size={16} aria-hidden="true" />
            {checkingTp ? "Checking…" : "Check saved connection"}
          </button>
          {tpResult?.mode === tpMode && (
            <p
              role="status"
              className={`text-sm ${tpResult.ok ? "font-medium text-emerald-700" : "text-rose-700"}`}
            >
              {tpResult.message}
            </p>
          )}
        </article>
      </div>
    </section>
  );
}
