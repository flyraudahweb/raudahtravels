import { defineConfig, loadEnv } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import path from "path";

const envDir = path.resolve(import.meta.dirname, "..", "..");

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, envDir, [
    "BASE_PATH",
    "FRONTEND_PORT",
    "PORT",
    "VITE_PORT",
  ]);
  const port = Number(env.FRONTEND_PORT || env.VITE_PORT) || 5173;
  const apiPort = Number(env.PORT) || 8080;

  return {
    envDir,
    base: env.BASE_PATH || "/",
    plugins: [react(), tailwindcss()],
    resolve: {
      alias: {
        "@": path.resolve(import.meta.dirname, "src"),
        "@assets": path.resolve(
          import.meta.dirname,
          "..",
          "..",
          "attached_assets",
        ),
      },
      dedupe: ["react", "react-dom"],
    },
    root: path.resolve(import.meta.dirname),
    build: {
      outDir: path.resolve(import.meta.dirname, "dist/public"),
      emptyOutDir: true,
      rollupOptions: {
        output: {
          // Keep shared dependencies out of lazy feature chunks and the entry module.
          onlyExplicitManualChunks: true,
          manualChunks(id) {
            const normalized = id.replace(/\\/g, "/");
            if (normalized.includes("commonjsHelpers.js")) return "vendor-interop";
            const pkg = normalized.split("/node_modules/").pop();
            if (!pkg || pkg === normalized) return;
            if (/^(react|react-dom|scheduler)\//.test(pkg)) return "vendor-react";
            if (/^(react-is|use-sync-external-store|tslib|cookie|js-cookie|swr|dequal|glob-to-regexp|use-callback-ref|use-sidecar|react-remove-scroll|react-remove-scroll-bar|react-style-singleton|aria-hidden|get-nonce|detect-node-es|@floating-ui|@emotion|@swc|@tanstack)\//.test(pkg)) return "vendor-shared";
            if (pkg.startsWith("@clerk/")) return "vendor-clerk";
            if (pkg.startsWith("@radix-ui/")) return "vendor-radix";
            if (/^(recharts|recharts-scale|victory-vendor)\//.test(pkg)) return "vendor-charts";
            if (/^(jspdf|jspdf-autotable|html2canvas)\//.test(pkg)) return "vendor-pdf";
          },
        },
      },
    },
    server: {
      port,
      strictPort: false,
      host: "0.0.0.0",
      allowedHosts: true,
      fs: {
        strict: true,
      },
      // Proxy /api requests to the local API server during development
      proxy: {
        "/api": {
          target: `http://localhost:${apiPort}`,
          changeOrigin: true,
          secure: false,
        },
      },
    },
    preview: {
      port,
      host: "0.0.0.0",
      allowedHosts: true,
    },
  };
});
