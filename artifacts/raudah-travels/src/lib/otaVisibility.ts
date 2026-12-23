import { createContext, useContext } from "react";
import * as ReactQuery from "@tanstack/react-query";
import { ota } from "./ota";

export type TravelPublicStatus = "live" | "coming_soon" | "disabled";

export interface PublicOtaConfig {
  flightsEnabled?: boolean;
  multiCityFlightSearchEnabled?: boolean;
  hotelsEnabled?: boolean;
  flightsPublicStatus?: TravelPublicStatus;
  hotelsPublicStatus?: TravelPublicStatus;
  travelComingSoonMessage?: string;
  nuiteeCheckoutEnabled?: boolean;
  nuiteeMode?: "test" | "live";
  travelportHotelCheckoutEnabled?: boolean;
  travelportFlightCheckoutEnabled?: boolean;
  travelportMode?: "test" | "live";
  salesEnabled?: boolean;
  bilalCheckoutEnabled?: boolean;
  nuiteeFlightCheckoutEnabled?: boolean;
  nuiteeFlightMode?: "test" | "live";
  bilalMode?: "test" | "live";
  mode?: "test" | "live";
  supportEmail?: string;
  supportPhone?: string;
}

export const DEFAULT_COMING_SOON_MESSAGE =
  "We’re completing verification with our global airline and hotel partners to bring you live fares and instant booking. Explore our Hajj & Umrah packages or contact our travel desk in the meantime.";

export function normalizeTravelPublicStatus(
  value: unknown,
): TravelPublicStatus {
  if (value === "coming_soon" || value === "disabled" || value === "live") {
    return value;
  }
  return "live";
}

const FallbackContext = createContext<ReactQuery.QueryClient | undefined>(
  undefined,
);

function getRealQueryClientContext(): typeof FallbackContext | undefined {
  try {
    return ReactQuery.QueryClientContext as typeof FallbackContext | undefined;
  } catch {
    return undefined;
  }
}

let fallbackClient: ReactQuery.QueryClient | undefined;
function getFallbackQueryClient(): ReactQuery.QueryClient | undefined {
  if (!fallbackClient) {
    try {
      if (typeof ReactQuery.QueryClient === "function") {
        fallbackClient = new ReactQuery.QueryClient({
          defaultOptions: {
            queries: {
              enabled: false,
              retry: false,
            },
          },
        });
      }
    } catch {
      return undefined;
    }
  }
  return fallbackClient;
}

/**
 * Reads public OTA flight & hotel visibility state safely across the live app
 * and isolated unit test harnesses (with or without a QueryClientProvider or
 * partial @tanstack/react-query mocks).
 */
export function useOtaVisibility() {
  const realContext = getRealQueryClientContext();
  const queryClient = useContext(realContext ?? FallbackContext);
  const canFetch = realContext ? Boolean(queryClient) : true;
  const resolvedClient = realContext
    ? (queryClient ?? getFallbackQueryClient())
    : undefined;

  const { data, isPending } = ReactQuery.useQuery(
    {
      queryKey: ["ota", "public-config"],
      queryFn: () => ota<PublicOtaConfig>("/config"),
      enabled: canFetch,
      staleTime: 30_000,
      retry: false,
    },
    resolvedClient,
  );

  const flightsStatus = normalizeTravelPublicStatus(data?.flightsPublicStatus);
  const hotelsStatus = normalizeTravelPublicStatus(data?.hotelsPublicStatus);
  const customMessage =
    typeof data?.travelComingSoonMessage === "string" &&
    data.travelComingSoonMessage.trim()
      ? data.travelComingSoonMessage.trim()
      : DEFAULT_COMING_SOON_MESSAGE;

  return {
    flightsStatus,
    hotelsStatus,
    comingSoonMessage: customMessage,
    config: canFetch ? data : undefined,
    isLoading: canFetch ? Boolean(isPending) : false,
  };
}
