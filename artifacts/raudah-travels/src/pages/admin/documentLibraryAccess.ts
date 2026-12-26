import { useUser } from "@clerk/react";
import { useQuery } from "@tanstack/react-query";

export const base = "/api/admin/document-library";

export type Department = { id: string; name: string; permissions: string[] };

export async function api<T>(path: string, options?: RequestInit): Promise<T> {
  const response = await fetch(base + path, { ...options, cache: "no-store" });
  if (!response.ok)
    throw new Error(
      (await response.json().catch(() => ({}))).error ||
        "Document library unavailable.",
    );
  return response.json();
}

export function useDocumentLibraryAccess() {
  const { user, isSignedIn } = useUser();
  return useQuery({
    queryKey: ["document-library", user?.id, "departments"],
    enabled: !!isSignedIn && !!user?.id,
    gcTime: 0,
    queryFn: ({ signal }) =>
      api<{ departments: Department[]; superAdmin: boolean }>("/departments", {
        signal,
      }),
  });
}
