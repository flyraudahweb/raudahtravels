import { useEffect, useLayoutEffect, useState, useRef, type FormEvent } from "react";
import { useLocation, useSearch } from "wouter";
import { SignInButton, useUser } from "@clerk/react";
import { LockKeyhole, ArrowRight } from "lucide-react";
import {
  ErrorMessage,
  FlightItinerary,
  Loading,
  RateConditions,
  TravelShell,
} from "./TravelSearchPage";
import { money, ota, OtaRequestError, travelButton, travelInput } from "@/lib/ota";
import { BookingSteps, tripTitle } from "./BookingPresentation";
import { TravelCancellationPolicy } from "./TravelPolicies";
import { StickySummaryPanel } from "@/components/nusuk/StickySummaryPanel";
import { TravelCallback } from "./TravelCallback";

export default function TravelCheckout({
  kind,
  offerId,
}: {
  kind: "flight" | "hotel";
  offerId: string;
}) {
  const { isLoaded, isSignedIn, user } = useUser(),
    [, navigate] = useLocation();
  const search = useSearch();
  const editBookingId = new URLSearchParams(search).get("edit");
  const [data, setData] = useState<any>(null),
    [error, setError] = useState(""),
    [previousFare, setPreviousFare] = useState<number>(),
    [busy, setBusy] = useState(false),
    [config, setConfig] = useState<any>(null),
    [configError, setConfigError] = useState(""),
    [configLoading, setConfigLoading] = useState(true),
    [configAttempt, setConfigAttempt] = useState(0);
  const [passportNumbers, setPassportNumbers] = useState<
    Record<number, string>
  >({});
  const checkoutKey = `${kind}:${offerId}:${editBookingId ?? ""}`,
    activeCheckout = useRef<string | null>(checkoutKey);
  const requestEpoch = useRef(0),
    submitting = useRef(false);
  useLayoutEffect(() => {
    const epoch = ++requestEpoch.current;
    activeCheckout.current = checkoutKey;
    submitting.current = false;
    setBusy(false);
    setData(null);
    setError("");
    setPreviousFare(undefined);
    setPassportNumbers({});
    if (!isLoaded || (kind === "hotel" && !isSignedIn)) return;
    const abort = new AbortController();
    Promise.all([
      ota(
        `/${kind === "flight" ? "flights/offers" : "hotels/quotes"}/${encodeURIComponent(offerId)}`,
        undefined,
        undefined,
        abort.signal,
      ),
      editBookingId && isSignedIn
        ? ota(
            `/bookings/${encodeURIComponent(editBookingId)}`,
            undefined,
            undefined,
            abort.signal,
          )
        : Promise.resolve(null),
    ])
      .then(([result, saved]) => {
        if (!abort.signal.aborted && requestEpoch.current === epoch) {
          const travellers =
            kind === "flight" ? result.offer?.passengers : result.quote?.guests;
          if (!Array.isArray(travellers) || !travellers.length)
            throw new Error(
              "Traveller information is unavailable for this offer. Please choose another option.",
            );
          const draft = saved?.booking;
          if (
            editBookingId &&
            (draft?.editableOfferId !== offerId || draft?.kind !== kind)
          )
            throw new Error(
              "This checkout can no longer be edited. Open My Trips to review it.",
            );
          if (draft) {
            if (kind === "flight") {
              const savedTravellers = new Map(
                draft.travellers.map((person: any) => [person.id, person]),
              );
              draft.travellers = travellers.map((person: any) =>
                savedTravellers.get(person.id),
              );
            }
            setPassportNumbers(
              Object.fromEntries(
                draft.travellers.map((person: any, index: number) => [
                  index,
                  person?.identity_documents?.[0]?.unique_identifier || "",
                ]),
              ),
            );
          }
          setData({ ...result, checkoutKey, draft });
        }
      })
      .catch((e) => {
        if (!abort.signal.aborted && requestEpoch.current === epoch)
          setError(e.message);
      });
    return () => {
      activeCheckout.current = null;
      requestEpoch.current++;
      abort.abort();
    };
  }, [
    offerId,
    kind,
    checkoutKey,
    editBookingId,
    isLoaded,
    isSignedIn,
    user?.id,
  ]);
  useEffect(() => {
    if (!isLoaded || (kind === "hotel" && !isSignedIn)) return;
    const abort = new AbortController();
    setConfigLoading(true);
    setConfigError("");
    ota("/config", undefined, undefined, abort.signal)
      .then((result) => {
        if (!abort.signal.aborted) {
          setConfig(result);
          setConfigLoading(false);
        }
      })
      .catch((e: any) => {
        if (!abort.signal.aborted) {
          setConfig(null);
          setConfigError(e instanceof Error ? e.message : "Could not load checkout configuration.");
          setConfigLoading(false);
        }
      });
    return () => abort.abort();
  }, [configAttempt, isLoaded, isSignedIn, kind, user?.id]);
  const offer =
    data?.checkoutKey === checkoutKey ? data?.offer || data?.quote : null;
  const passportRequired = Boolean(offer?.passenger_identity_documents_required);
  const domestic = kind === "flight" && offerId.startsWith("bilal_");
  const nuitee = kind === "hotel" && offerId.startsWith("nqt_");
  const nFlight = kind === "flight" && offerId.startsWith("nfa_");
  const tpFlight = kind === "flight" && offerId.startsWith("tp_");
  const tpHotel = kind === "hotel" && offerId.startsWith("tpq_");
  const salesEnabled = nFlight
    ? config?.nuiteeFlightCheckoutEnabled
    : tpFlight
      ? config?.travelportFlightCheckoutEnabled
      : tpHotel
        ? config?.travelportHotelCheckoutEnabled
        : nuitee
          ? config?.nuiteeCheckoutEnabled
          : domestic
            ? config?.bilalCheckoutEnabled
            : config?.salesEnabled;
  const lastTravelDate = (offer?.slices || [])
    .flatMap((slice: any) =>
      (slice.segments || []).map((segment: any) =>
        String(segment.arriving_at || segment.departing_at).slice(0, 10),
      ),
    )
    .sort()
    .at(-1);
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!offer || !salesEnabled || submitting.current) return;
    const epoch = requestEpoch.current;
    submitting.current = true;
    setError("");
    setBusy(true);
    const checkoutForm = event.currentTarget;
    const form = new FormData(checkoutForm);
    const contact = {
      email: String(form.get("email")),
      phone: String(form.get("phone")),
      ...(nFlight ? { phoneCountryCode: String(form.get("callingCode")) } : {}),
      specialRequests: String(form.get("specialRequests") || ""),
    };
    const travellers = (
      kind === "flight" ? offer.passengers : offer.guests
    ).map((p: any, i: number) => ({
      given_name: String(form.get(`given_${i}`)),
      family_name: String(form.get(`family_${i}`)),
      ...(kind === "flight"
        ? {
            id: p.id,
            born_on: String(form.get(`dob_${i}`)),
            gender: String(form.get(`gender_${i}`)),
            title: String(form.get(`title_${i}`)),
            email: contact.email,
            phone_number: contact.phone,
            ...(nFlight
              ? {
                  nationality: String(
                    form.get(`nationality_${i}`),
                  ).toUpperCase(),
                }
              : {}),
            ...(String(form.get(`passport_${i}`) ?? "").trim()
              ? {
                  identity_documents: [
                    {
                      type: "passport",
                      unique_identifier: String(form.get(`passport_${i}`)).trim(),
                      issuing_country_code: String(
                        form.get(`country_${i}`),
                      ).toUpperCase(),
                      expires_on: String(form.get(`expiry_${i}`)),
                      ...(domestic
                        ? {
                            issued_on: String(form.get(`issued_${i}`)),
                            nationality: String(
                              form.get(`nationality_${i}`),
                            ).toUpperCase(),
                          }
                        : {}),
                    },
                  ],
                }
              : {}),
          }
        : {}),
    }));
    try {
      const { booking } = await ota("/bookings", {
        kind,
        offerId,
        ...(editBookingId
          ? { editBookingId, editRevision: data.draft.revision }
          : {}),
        contact,
        travellers,
        expectedTotalKobo: data.pricing.totalKobo,
        acceptedTerms: form.get("terms") === "on",
      });
      // Persist first and navigate to the durable checkout before initiating a redirect.
      if (
        activeCheckout.current === checkoutKey &&
        requestEpoch.current === epoch
      )
        navigate(`/travel/bookings/${booking.id}`);
    } catch (e: any) {
      if (requestEpoch.current !== epoch) return;
      if ((nFlight || tpFlight) && e instanceof OtaRequestError && e.code === "flight_fare_changed") {
        try {
          const current = await ota(`/flights/offers/${encodeURIComponent(offerId)}`);
          if (requestEpoch.current !== epoch) return;
          if (current.pricing.totalKobo !== data.pricing.totalKobo) {
            setPreviousFare(data.pricing.totalKobo);
            setData({ ...data, ...current });
            const terms = checkoutForm.elements.namedItem("terms");
            if (terms instanceof HTMLInputElement) terms.checked = false;
            return;
          }
        } catch (refreshError) {
          if (requestEpoch.current !== epoch) return;
          setError(refreshError instanceof Error ? refreshError.message : "The current fare could not be checked. Please try again.");
          return;
        }
      }
      setError(e.message);
    } finally {
      if (requestEpoch.current === epoch) {
        submitting.current = false;
        setBusy(false);
      }
    }
  }
  if (!isLoaded)
    return (
      <TravelShell>
        <Loading />
      </TravelShell>
    );
  if (!isSignedIn)
    return (
      <TravelShell>
        <div className="raudah-card mx-auto max-w-lg p-6 text-center sm:p-10">
          <LockKeyhole className="mx-auto mb-4 text-indigo-600" size={36} />
          <h1 className="mb-3 text-2xl font-black">
            Keep your booking in one place.
          </h1>
          <p className="mb-6 text-slate-500">
            Sign in to save traveller details, pay securely and access your
            itinerary.
          </p>
          <SignInButton mode="modal">
            <button className={travelButton}>Sign in to continue</button>
          </SignInButton>
        </div>
        {kind === "flight" && offer && (
          <div className="mx-auto mt-5 max-w-lg">
            <TravelCancellationPolicy kind="flight" offer={offer} />
          </div>
        )}
      </TravelShell>
    );
  const callback = <TravelCallback key={checkoutKey} request={editBookingId && data?.draft
    ? { source: "booking", bookingId: editBookingId }
    : { source: "checkout", kind, offerId, trip: tripTitle({ kind, offer }).slice(0, 150) }} />;
  return (
    <TravelShell>
      <BookingSteps step={1} />
      <h1 className="mb-5 text-2xl font-bold tracking-tight text-[#1C1F66] md:text-3xl">
        {editBookingId
          ? "Edit your checkout"
          : nFlight && !salesEnabled
            ? "Review your flight"
            : "Review your trip and add travellers"}
      </h1>
      {error && <ErrorMessage message={error} />}
      {!offer && error && <div className="mt-4 max-w-lg">{callback}</div>}
      {!offer && !error ? (
        <Loading />
      ) : (
        offer && (
          <div className="grid min-w-0 items-start gap-6 lg:grid-cols-[minmax(0,1fr)_360px] xl:grid-cols-[minmax(0,1fr)_390px] lg:[&>aside]:max-h-[calc(100dvh-7rem)] lg:[&>aside]:overflow-y-auto lg:[&>aside]:rounded-2xl lg:[&>aside>div.fixed]:hidden">
            {nFlight && !salesEnabled && (
              <section className="space-y-3 raudah-card p-5 sm:p-6">
                <h2 className="text-lg font-bold">Booking assistance</h2>
                <p className="text-sm text-slate-600">
                  This fare is available to review. Contact our travel team for
                  help booking it.
                </p>
                <TravelCancellationPolicy kind={kind} offer={offer} />
                {config?.supportEmail && (
                  <a
                    className={travelButton}
                    href={`mailto:${config.supportEmail}`}
                  >
                    Contact travel support
                  </a>
                )}
              </section>
            )}
            <form
              onSubmit={submit}
              hidden={nFlight && !salesEnabled}
              className="min-w-0 space-y-5 [&_input]:scroll-mt-32 [&_input]:scroll-mb-36 [&_select]:scroll-mb-36 [&_textarea]:scroll-mb-36"
            >
              <section className="raudah-card p-5 sm:p-6">
                <h2 className="mb-4 text-xl font-bold">Contact details</h2>
                <p className="mb-4 text-sm text-slate-500">
                  Booking updates go to this address. Enter a phone number with
                  country code.
                </p>
                <div className="grid gap-4 sm:grid-cols-2">
                  <label className="text-sm">
                    Email
                    <input
                      name="email"
                      type="email"
                      defaultValue={
                        data.draft?.contact?.email ||
                        user?.primaryEmailAddress?.emailAddress
                      }
                      required
                      maxLength={254}
                      className={`${travelInput} mt-1`}
                    />
                  </label>
                  <label className="text-sm">
                    Phone
                    <input
                      name="phone"
                      defaultValue={data.draft?.contact?.phone}
                      type="tel"
                      placeholder="+2348012345678"
                      pattern="\+[1-9][0-9]{6,14}"
                      required
                      className={`${travelInput} mt-1`}
                    />
                  </label>
                  {nFlight && (
                    <label className="text-sm">
                      Phone country calling code
                      <input
                        name="callingCode"
                        inputMode="numeric"
                        defaultValue={
                          data.draft?.contact?.phoneCountryCode || "234"
                        }
                        pattern="[1-9][0-9]{0,2}"
                        required
                        className={`${travelInput} mt-1`}
                      />
                    </label>
                  )}
                </div>
              </section>
              {(kind === "flight" ? offer.passengers : offer.guests || []).map(
                (passenger: any, i: number) => {
                  const saved = data.draft?.travellers?.[i];
                  const passport = saved?.identity_documents?.[0];
                  const showPassportDetails = passportRequired || Boolean(passportNumbers[i]?.trim());
                  return (
                    <section
                      key={passenger.id || i}
                      className="raudah-card p-5 sm:p-6"
                    >
                      <h2 className="mb-2 text-lg font-bold">
                        {kind === "flight"
                          ? "Traveller"
                          : nuitee || tpHotel
                            ? "Lead guest for room"
                            : "Guest"}{" "}
                        {i + 1}{" "}
                        {passenger.age != null ? `· age ${passenger.age}` : ""}
                      </h2>
                      <p className="mb-4 text-sm text-slate-500">
                        Use names exactly as shown on the travel document.
                      </p>
                      <div className="grid gap-4 sm:grid-cols-2">
                        <label className="text-sm">
                          First Name
                          <input
                            name={`given_${i}`}
                            defaultValue={saved?.given_name}
                            required
                            maxLength={100}
                            className={`${travelInput} mt-1`}
                          />
                        </label>
                        <label className="text-sm">
                          Last Name
                          <input
                            name={`family_${i}`}
                            defaultValue={saved?.family_name}
                            required
                            maxLength={100}
                            className={`${travelInput} mt-1`}
                          />
                        </label>
                        {kind === "flight" && (
                          <>
                            <label className="text-sm">
                              Date of birth
                              <input
                                type="date"
                                name={`dob_${i}`}
                                defaultValue={saved?.born_on}
                                required
                                max={new Date().toISOString().slice(0, 10)}
                                className={`${travelInput} mt-1`}
                              />
                            </label>
                            <label className="text-sm">
                              Gender on travel document
                              <select
                                name={`gender_${i}`}
                                defaultValue={saved?.gender}
                                required
                                className={`${travelInput} mt-1`}
                              >
                                <option value="">Select</option>
                                <option value="m">Male</option>
                                <option value="f">Female</option>
                              </select>
                            </label>
                            <label className="text-sm">
                              Title
                              <select
                                name={`title_${i}`}
                                defaultValue={saved?.title}
                                required
                                className={`${travelInput} mt-1`}
                              >
                                {(domestic || nFlight
                                  ? ["mr", "ms", "mrs", "miss"]
                                  : ["mr", "ms", "mrs", "miss", "dr"]
                                ).map((t) => (
                                  <option key={t} value={t}>
                                    {t.toUpperCase()}
                                  </option>
                                ))}
                              </select>
                            </label>
                            <label className="text-sm">
                              Passport number{" "}
                              {passportRequired
                                ? ""
                                : "(optional for this fare)"}
                              <input
                                name={`passport_${i}`}
                                minLength={4}
                                maxLength={30}
                                required={passportRequired}
                                value={passportNumbers[i] || ""}
                                onChange={(e) =>
                                  setPassportNumbers((previous) => ({
                                    ...previous,
                                    [i]: e.target.value,
                                  }))
                                }
                                className={`${travelInput} mt-1`}
                              />
                            </label>
                            {nFlight && (
                              <label className="text-sm">
                                Nationality (2 letters)
                                <input
                                  name={`nationality_${i}`}
                                  defaultValue={saved?.nationality}
                                  placeholder="NG"
                                  pattern="[a-zA-Z]{2}"
                                  maxLength={2}
                                  required
                                  className={`${travelInput} mt-1 uppercase`}
                                />
                              </label>
                            )}
                            {showPassportDetails && (
                              <>
                                <label className="text-sm">
                                  Issuing country (2 letters)
                                  <input
                                    name={`country_${i}`}
                                    defaultValue={passport?.issuing_country_code}
                                    placeholder="NG"
                                    pattern="[a-zA-Z]{2}"
                                    maxLength={2}
                                    required
                                    className={`${travelInput} mt-1 uppercase`}
                                  />
                                </label>
                                <label className="text-sm">
                                  Passport expiry
                                  <input
                                    name={`expiry_${i}`}
                                    defaultValue={passport?.expires_on}
                                    type="date"
                                    min={
                                      lastTravelDate ||
                                      new Date().toISOString().slice(0, 10)
                                    }
                                    required
                                    className={`${travelInput} mt-1`}
                                  />
                                </label>
                              </>
                            )}
                            {domestic && showPassportDetails && (
                              <>
                                <label className="text-sm">
                                  Passport issue date
                                  <input
                                    name={`issued_${i}`}
                                    type="date"
                                    defaultValue={passport?.issued_on}
                                    required
                                    className={`${travelInput} mt-1`}
                                  />
                                </label>
                                <label className="text-sm">
                                  Nationality (2 letters)
                                  <input
                                    name={`nationality_${i}`}
                                    defaultValue={passport?.nationality}
                                    pattern="[a-zA-Z]{2}"
                                    maxLength={2}
                                    required
                                    className={`${travelInput} mt-1 uppercase`}
                                  />
                                </label>
                              </>
                            )}
                          </>
                        )}
                      </div>
                    </section>
                  );
                },
              )}
              {kind === "hotel" && (
                <label className="block raudah-card p-5 sm:p-6 text-sm">
                  Special requests (optional)
                  <textarea
                    name="specialRequests"
                    defaultValue={data.draft?.contact?.specialRequests}
                    maxLength={1000}
                    placeholder="Requests are subject to availability. Do not include medical or sensitive information."
                    className={`${travelInput} mt-3 min-h-24`}
                  />
                </label>
              )}
              <TravelCancellationPolicy kind={kind} offer={offer} />
              <section id="checkout-terms" tabIndex={-1}
                className="raudah-card scroll-mt-[calc(5rem+var(--raudah-safe-top))] space-y-4 p-5 sm:p-6">
                {previousFare !== undefined && (
                  <p role="status" className="rounded-xl bg-amber-50 p-3 text-sm text-amber-950">
                    The fare changed from {money(previousFare)} to <strong>{money(data.pricing.totalKobo)}</strong>.
                    Your traveller details are still here. Review the updated total and accept the terms to continue.
                  </p>
                )}
                <label className="flex items-start gap-3 text-sm text-slate-600">
                  <input
                    type="checkbox"
                    name="terms"
                    required
                    className="mt-1"
                  />
                  <span>
                    I have checked all names, dates and travel requirements, and
                    accept the supplier’s fare or room rate, the cancellation
                    policy above, and the{" "}
                    <a
                      href="/terms#travel-cancellations"
                      target="_blank"
                      rel="noreferrer"
                      className="text-indigo-700 underline"
                    >
                      Raudah terms
                    </a>
                    . Price and availability will be checked before payment.
                  </span>
                </label>
                <button
                  disabled={busy || !salesEnabled}
                  className={`${travelButton} w-full`}
                >
                  {busy ? "Checking and saving…" : previousFare !== undefined
                    ? `Continue at ${money(data.pricing.totalKobo)}` : "Save and continue to payment"}
                  <ArrowRight size={16} />
                </button>
                {configError ? (
                  <div role="alert" className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-800">
                    <span>Could not load checkout settings ({configError}).</span>
                    <button
                      type="button"
                      onClick={() => setConfigAttempt((n) => n + 1)}
                      className="rounded-lg bg-red-700 px-3 py-1 text-xs font-bold text-white hover:bg-red-800"
                    >
                      Retry
                    </button>
                  </div>
                ) : !configLoading && !salesEnabled && (
                  <p className="text-sm text-amber-800">
                    Online sales are currently unavailable. Please contact
                    support.
                  </p>
                )}
              </section>
            </form>
            <StickySummaryPanel
              total={money(data.pricing.totalKobo)}
              action={
                <a href="#checkout-total"
                  className="inline-flex min-h-11 shrink-0 items-center gap-2 rounded-xl bg-[#2D3199] px-4 text-sm font-bold text-white hover:bg-[#25297F] focus-visible:ring-2">
                  Review total <ArrowRight size={16} aria-hidden="true" />
                </a>
              }
            >
              <section className="mb-5 min-w-0 wrap-anywhere">
                <h2 className="raudah-gradient -mx-5 -mt-5 mb-5 rounded-t-2xl px-5 py-4 text-lg font-bold text-white">
                  Your trip
                </h2>
                {kind === "flight" ? (
                  <FlightItinerary offer={offer} />
                ) : (
                  <>
                    <h3 className="font-bold">{offer.accommodation?.name}</h3>
                    <p className="mt-2 text-sm">
                      {offer.accommodation?.location?.address?.line_one}
                    </p>
                    <p className="my-3 text-sm">
                      {offer.check_in_date} → {offer.check_out_date} ·{" "}
                      {offer.rooms} room(s)
                      {!(nuitee || tpHotel) && ` · ${offer.guests?.length} guest(s)`}
                    </p>
                    <p className="mb-4 text-xs text-slate-500">
                      Check-in after{" "}
                      {offer.accommodation?.check_in_information
                        ?.check_in_after_time || "the property's stated time"}
                      . Check-out before{" "}
                      {offer.accommodation?.check_in_information
                        ?.check_out_before_time || "the property's stated time"}
                      .
                    </p>
                    {offer.accommodation?.rooms?.map((r: any, i: number) => (
                      <div key={i}>
                        <p className="font-bold">{r.name}</p>
                        {r.rates?.map((rate: any) => (
                          <RateConditions key={rate.id} rate={rate} />
                        ))}
                      </div>
                    ))}
                  </>
                )}
                <dl id="checkout-total" tabIndex={-1}
                  className="mt-5 scroll-mt-[calc(6rem+var(--raudah-safe-top))] space-y-3 border-t pt-5 text-sm [&>div]:gap-3 [&_dd]:text-right">
                  <div className="flex justify-between">
                    <dt>Travel fare, taxes & markup</dt>
                    <dd>
                      {money(
                        data.pricing.supplierKobo + data.pricing.markupKobo,
                      )}
                    </dd>
                  </div>
                  <div className="flex justify-between">
                    <dt>Service fee</dt>
                    <dd>{money(data.pricing.feeKobo)}</dd>
                  </div>
                  <div className="flex justify-between border-t pt-3 text-lg font-bold text-[#1C1F66]">
                    <dt>Pay online</dt>
                    <dd>{money(data.pricing.totalKobo)}</dd>
                  </div>
                </dl>
                {(domestic || nuitee || nFlight || tpFlight || tpHotel
                  ? offer.mode
                  : config?.mode) === "test" && (
                  <p className="mt-4 rounded-lg bg-amber-100 p-3 text-xs text-amber-900">
                    Sandbox booking · test payments only
                  </p>
                )}
                {!(nFlight && !salesEnabled) && (
                  <a href="#checkout-terms"
                    className="mt-3 inline-flex min-h-11 items-center text-sm font-bold text-[#2D3199] underline underline-offset-4 lg:hidden">
                    Back to terms and payment
                  </a>
                )}
              </section>
              {callback}
              <div className="mt-4 rounded-2xl bg-[#F6F8FE] p-4 text-sm text-[#1C1F66] wrap-anywhere">
                <h3 className="font-bold">Need a hand?</h3>
                <p className="mt-2">
                  {config?.supportEmail ||
                    "Contact our support team through the Contact page."}
                </p>
                <p>{config?.supportPhone}</p>
              </div>
            </StickySummaryPanel>
          </div>
        )
      )}
    </TravelShell>
  );
}
