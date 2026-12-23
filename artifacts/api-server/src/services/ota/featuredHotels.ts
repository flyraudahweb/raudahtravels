import {
  nuiteeHotelSearchReady,
  travelportHotelSearchReady,
  type OtaConfig,
} from "./config";
import { searchNuiteeHotels } from "./nuitee";
import { searchTravelportHotels } from "./travelportHotels";

const cities = [
  { city: 0, latitude: 21.4225, longitude: 39.8262 },
  { city: 1, latitude: 24.4672, longitude: 39.6111 },
];
type Availability = {
  checkIn: string;
  checkOut: string;
  destinations: { city: number; count: number | null }[];
};
let cache:
  | {
      key: string;
      checkIn: string;
      expiresAt: number;
      result: Promise<Availability>;
    }
  | undefined;

export function featuredHotelAvailability(config: OtaConfig) {
  if ((config.hotelsPublicStatus ?? "live") !== "live") return null;
  const useNuitee =
    config.nuiteeMode === "live" && nuiteeHotelSearchReady(config);
  const useTravelport = travelportHotelSearchReady(config);
  if (!useNuitee && !useTravelport) return null;
  const date = (days: number) =>
    new Date(Date.now() + days * 86400000).toISOString().slice(0, 10);
  const checkIn = date(14);
  const checkOut = date(16);
  const cacheKey = `${useNuitee ? "n" : ""}${useTravelport ? `tp:${config.travelportMode}` : ""}`;
  if (
    cache?.key === cacheKey &&
    cache?.checkIn === checkIn &&
    cache.expiresAt > Date.now()
  )
    return cache.result;

  const pending = {
    key: cacheKey,
    checkIn,
    expiresAt: Date.now() + 15 * 60000,
    result: Promise.allSettled(
      cities.map(async ({ city, latitude, longitude }) => {
        const searchInput = {
          latitude,
          longitude,
          checkIn,
          checkOut,
          rooms: 1,
          adults: 1,
          childAges: [] as number[],
          guestNationality: "NG",
        };
        const settled = await Promise.allSettled([
          ...(useNuitee ? [searchNuiteeHotels(config, searchInput)] : []),
          ...(useTravelport
            ? [searchTravelportHotels(config, searchInput)]
            : []),
        ]);
        const fulfilled = settled.filter(
          (item): item is PromiseFulfilledResult<any[]> =>
            item.status === "fulfilled",
        );
        if (!fulfilled.length) throw new Error("unavailable");
        const count = fulfilled.reduce(
          (sum, item) => sum + item.value.length,
          0,
        );
        return { city, count };
      }),
    ).then((results) => {
      if (results.some((result) => result.status === "rejected"))
        pending.expiresAt = Date.now() + 60000;
      return {
        checkIn,
        checkOut,
        destinations: results.map((result, index) =>
          result.status === "fulfilled"
            ? result.value
            : { city: cities[index].city, count: null },
        ),
      };
    }),
  };
  cache = pending;
  return pending.result;
}
