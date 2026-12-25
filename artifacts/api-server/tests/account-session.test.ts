// @vitest-environment jsdom
import { act, createElement as h, useState } from "react";
import { createRoot } from "react-dom/client";
import { useQueryClient, type QueryClient } from "@tanstack/react-query";
import { expect, it, vi } from "vitest";
import AccountSession from "../../raudah-travels/src/components/AccountSession";

const sync = vi.fn();
let account = "first";
vi.mock("@clerk/react", () => ({
  useUser: () => ({
    isLoaded: true,
    user: { id: account, primaryEmailAddress: { emailAddress: account + "@example.test" } },
  }),
}));
vi.mock("@workspace/api-client-react", () => ({
  useSyncProfile: () => ({ mutate: sync }),
  getGetProfileQueryKey: () => ["profile"],
}));

it("starts a clean session and syncs the new profile after an in-tab account change", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.createElement("div");
  const root = createRoot(container);
  let client!: QueryClient;
  function Portal() {
    client = useQueryClient();
    const [draft] = useState(account);
    return h("div", null, draft, client.getQueryData<string>(["profile"]));
  }
  const render = () => act(async () => root.render(h(AccountSession, { children: h(Portal) })));
  try {
    await render();
    await act(async () => {
      sync.mock.calls[0][1].onError();
      window.dispatchEvent(new Event("online"));
      window.dispatchEvent(new Event("focus"));
    });
    expect(sync).toHaveBeenCalledTimes(2);
    const previous = client;
    previous.setQueryData(["profile"], "-private");
    await render();
    expect(container.textContent).toBe("first-private");
    account = "second";
    await render();
    expect(container.textContent).toBe("second");
    expect(client).not.toBe(previous);
    expect(previous.getQueryData(["profile"])).toBeUndefined();
    expect(sync.mock.calls.map(([payload]) => payload.data.clerkUserId)).toEqual(["first", "first", "second"]);
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
});
