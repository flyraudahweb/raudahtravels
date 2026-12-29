import { Component, type ReactNode } from "react";
import { useLocation } from "wouter";

const retryKey = "flyraudah:last-module-reload";
const moduleError = /failed to fetch dynamically imported module|error loading dynamically imported module|importing a module script failed|unable to preload css|loading chunk .+ failed/i;

// A deployment can replace the files referenced by a tab that is already open.
// Limit automatic reloads across redirects, including when storage is unavailable.
function canReload() {
  try {
    const lastReload = Number(sessionStorage.getItem(retryKey));
    const now = Date.now();
    if (now - lastReload < 60_000) return false;
    sessionStorage.setItem(retryKey, String(now));
    return true;
  } catch {
    return false;
  }
}

class RouteErrorBoundaryInner extends Component<{ children: ReactNode; resetKey: string }> {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  componentDidUpdate(prevProps: { children: ReactNode; resetKey: string }) {
    if (this.state.failed && prevProps.resetKey !== this.props.resetKey) {
      this.setState({ failed: false });
    }
  }

  componentDidCatch(error: Error) {
    if (moduleError.test(error?.message) && canReload()) {
      window.location.reload();
    }
  }

  render() {
    if (!this.state.failed) return this.props.children;

    return (
      <main className="grid min-h-screen place-items-center bg-[#F8F9FF] px-5">
        <div role="alert" className="w-full max-w-md rounded-3xl border border-slate-200 bg-white p-7 text-center shadow-sm">
          <h1 className="text-xl font-bold text-[#1C1F66]">We couldn’t load this page</h1>
          <p className="mt-2 text-sm text-slate-600">Check your connection and reload the page to try again.</p>
          <div className="mt-6 flex flex-wrap items-center justify-center gap-5">
            <button type="button" onClick={() => window.location.reload()}
              className="rounded-xl bg-[#2D3199] px-5 py-3 text-sm font-bold text-white hover:bg-[#1C1F66]">
              Reload page
            </button>
            <a href={import.meta.env.BASE_URL} className="text-sm font-bold text-[#2D3199] hover:underline">
              Back to home
            </a>
          </div>
        </div>
      </main>
    );
  }
}

export default function RouteErrorBoundary({ children }: { children: ReactNode }) {
  const [location] = useLocation();
  return <RouteErrorBoundaryInner resetKey={location}>{children}</RouteErrorBoundaryInner>;
}
