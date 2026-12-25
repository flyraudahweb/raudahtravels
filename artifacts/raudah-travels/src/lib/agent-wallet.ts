// All agent pages share this cache. Never cache an error response as a balance.
export async function fetchAgentWallet() {
  const response = await fetch("/api/agents/wallet", { credentials: "include", cache: "no-store" });
  if (!response.ok) throw new Error("Wallet unavailable");
  const wallet = await response.json();
  if (!Number.isFinite(wallet?.balance) || !Array.isArray(wallet.transactions))
    throw new Error("Wallet unavailable");
  return wallet;
}
