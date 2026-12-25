import { useEffect, useRef, useState, type ReactNode } from "react";
import { QueryClient, QueryClientProvider, useQueryClient } from "@tanstack/react-query";
import { useUser } from "@clerk/react";
import { getGetProfileQueryKey, useSyncProfile } from "@workspace/api-client-react";

const createQueryClient = () => new QueryClient({
  defaultOptions: {
    queries: {
      retry: false,
      refetchOnWindowFocus: false,
    },
  },
});

function ProfileSyncer() {
  const { user, isLoaded } = useUser();
  const syncProfile = useSyncProfile({ mutation: { retry: 1, retryDelay: 1000 } });
  const synced = useRef(false);
  const qc = useQueryClient();

  useEffect(() => {
    if (!isLoaded || !user?.primaryEmailAddress?.emailAddress) return;
    function attempt() {
      if (!user || synced.current) return;
      synced.current = true;
      syncProfile.mutate(
        {
          data: {
            clerkUserId: user.id,
            email: user.primaryEmailAddress?.emailAddress ?? "",
            fullName: user.fullName?.trim() || user.firstName?.trim() || "Pilgrim",
            avatarUrl: user.imageUrl,
          },
        },
        {
          onError: () => { synced.current = false; },
          onSuccess: () => {
            qc.invalidateQueries({ queryKey: getGetProfileQueryKey() });
          },
        },
      );
    }
    attempt();
    window.addEventListener("focus", attempt);
    window.addEventListener("online", attempt);
    return () => {
      window.removeEventListener("focus", attempt);
      window.removeEventListener("online", attempt);
    };
  }, [isLoaded, user, qc, syncProfile.mutate]);

  return null;
}

// A different signed-in identity gets a fresh cache, sync and form state.
export default function AccountSession({ children }: { children: ReactNode }) {
  const { user } = useUser();
  return <SessionRoutes key={user?.id ?? "guest"}>{children}</SessionRoutes>;
}

function SessionRoutes({ children }: { children: ReactNode }) {
  const [client] = useState(createQueryClient);
  useEffect(() => {
    try {
      localStorage.removeItem("user_booking_draft");
      localStorage.removeItem("agent_client_draft");
    } catch { /* Storage is optional. */ }
    return () => client.clear();
  }, [client]);

  return (
    <QueryClientProvider client={client}>
      <ProfileSyncer />
      {children}
    </QueryClientProvider>
  );
}
