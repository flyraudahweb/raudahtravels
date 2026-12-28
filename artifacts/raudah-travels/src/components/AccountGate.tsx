import { CompletePhone } from "./BookingHelp";
import { useEffect, useState, type ReactNode, type ComponentType } from "react";
import { useClerk, useUser } from "@clerk/react";
import { Redirect } from "wouter";
import { getGetProfileQueryKey, useGetProfile, type UserProfile } from "@workspace/api-client-react";

type Portal = "/dashboard" | "/agent" | "/admin";

export function portalFor(role: string): Portal | undefined {
  switch (role) {
    case "user":
    case "pilgrim":
      return "/dashboard";
    case "agent":
      return "/agent";
    case "admin":
    case "super_admin":
    case "staff":
      return "/admin";
    default:
      return undefined;
  }
}

export function AccountStatus({ problem }: { problem?: string }) {
  const { signOut } = useClerk();
  const [slow, setSlow] = useState(false);
  useEffect(() => {
    if (problem) return;
    const timeout = window.setTimeout(() => setSlow(true), 15_000);
    return () => window.clearTimeout(timeout);
  }, [problem]);

  return (
    <main className="grid min-h-screen place-items-center bg-[#F0F2FF] p-5 text-center">
      {problem || slow ? (
        <div role="alert" className="w-full max-w-md rounded-3xl border border-slate-200 bg-white p-7 shadow-sm">
          <h1 className="text-xl font-bold text-[#1C1F66]">We couldn’t open your account</h1>
          <p className="mt-2 text-sm text-slate-600">{problem || "This is taking longer than usual. Check your connection and try again."}</p>
          <div className="mt-6 flex flex-wrap items-center justify-center gap-5 text-sm font-bold">
            <button type="button" onClick={() => window.location.reload()} className="rounded-xl bg-[#2D3199] px-5 py-3 text-white">Try again</button>
            <a className="text-[#2D3199] hover:underline" href={import.meta.env.BASE_URL + "contact"}>Contact support</a>
            <button type="button" className="text-slate-600" onClick={() => signOut({ redirectUrl: import.meta.env.BASE_URL })}>Sign out</button>
          </div>
        </div>
      ) : (
        <div role="status" className="grid justify-items-center gap-4 text-sm font-medium text-slate-600">
          <div className="h-10 w-10 animate-spin rounded-full border-4 border-[#2D3199] border-t-transparent" />
          Opening your account…
        </div>
      )}
    </main>
  );
}

// The sign-in redirect and all three portals must agree about the destination.
// Keep the portal unmounted until the current account has been identified.
export function AuthEntry({ children }: { children: ReactNode }) {
  const { isLoaded, isSignedIn } = useUser();
  if (!isLoaded) return <AccountStatus />;
  if (isSignedIn) return <AccountGate />;
  return <>{children}</>;
}

export default function AccountGate({ portal, component: Page }: {
  portal?: Portal;
  component?: ComponentType<{ profile: UserProfile }>;
}) {
  const { user, isLoaded, isSignedIn } = useUser();
  const { data: profile, isError, error, isPending } = useGetProfile({
    query: {
      queryKey: getGetProfileQueryKey(),
      enabled: !!isSignedIn,
      // New accounts can briefly have no profile while the first sync completes.
      retry: (attempt, err) => attempt < (err?.status === 404 ? 3 : 1),
      retryDelay: 700,
      refetchOnWindowFocus: true,
    },
  });

  if (!isLoaded) return <AccountStatus />;
  if (!isSignedIn) return <><Redirect to="/sign-in" replace /><AccountStatus /></>;
  if (isPending) return <AccountStatus />;
  if (!profile || profile.clerkUserId !== user.id || (isError && [401, 403, 404].includes(error?.status))) {
    return <AccountStatus problem="We couldn’t verify your profile. Try again or sign out and sign back in." />;
  }
  const status = (profile as UserProfile & { accountStatus?: string }).accountStatus;
  if (status && status !== "active") {
    return <AccountStatus problem="Your account is currently unavailable. Please contact support for assistance." />;
  }
  const destination = portalFor(profile.role);
  if (!destination) return <AccountStatus problem="Your dashboard access needs to be checked. Please contact support." />;
  if (!Page || destination !== portal) return <><Redirect to={destination} replace /><AccountStatus /></>;
  if (portal === "/dashboard" && (profile as UserProfile & {needsPhone?:boolean}).needsPhone
    && !/\/(pay|payments|return|callback)\/?$/.test(window.location.pathname)) return <CompletePhone />;
  return <Page key={user.id} profile={profile} />;
}
