import { servePublicSite } from "./services/publicSite";
import { db, packagesTable } from "@workspace/db";
import { and, eq } from "drizzle-orm";
import express, { type Express } from "express";
import path from "path";
import cors from "cors";
import helmet from "helmet";
import pinoHttp from "pino-http";
import { clerkMiddleware, getAuth } from "@clerk/express";
import { publishableKeyFromHost } from "@clerk/shared/keys";
import router from "./routes";
import { activeAccount } from "./middlewares/activeAccount";
import otaRouter from "./routes/ota.js";
import { mobileOtaRouter, mobileOtaError } from "./services/ota/mobileRoutes";
import { logger } from "./lib/logger";
import {
  CLERK_PROXY_PATH,
  clerkProxyMiddleware,
  getClerkProxyHost,
} from "./middlewares/clerkProxyMiddleware";

const app: Express = express();
const proxyHops = Number(process.env.TRUST_PROXY_HOPS || 0);
if (!Number.isInteger(proxyHops) || proxyHops < 0 || proxyHops > 5) throw new Error("Invalid TRUST_PROXY_HOPS");
if (proxyHops) app.set("trust proxy", proxyHops);

app.use(
  pinoHttp({
    logger,
    serializers: {
      req(req) {
        return {
          id: req.id,
          method: req.method,
          url: req.url?.split("?")[0],
        };
      },
      res(res) {
        return {
          statusCode: res.statusCode,
        };
      },
    },
  }),
);

// Includes provider returns and public receipt verification. Explicit public
// API caching policies may override this default for non-personal resources.
app.use("/api", (_req,res,next)=>{
  res.set("Cache-Control","private, no-store");
  res.set("X-Robots-Tag","noindex, nofollow");
  next();
});
app.use(CLERK_PROXY_PATH, clerkProxyMiddleware());

// Security headers — disable X-Powered-By, set sensible CSP/HSTS defaults.
// crossOriginResourcePolicy is set to "cross-origin" so the Vite dev proxy and
// external frontends can fetch API responses.
app.use(helmet({
  crossOriginResourcePolicy: { policy: "cross-origin" },
  contentSecurityPolicy: false, // API — no HTML to protect
}));

// CORS configuration:
// - In production, use CORS_ORIGIN env var or APP_URL
// - In development, allow localhost Vite dev server
const corsOrigins: (string | RegExp)[] = [];

if (process.env.CORS_ORIGIN) {
  // Support comma-separated origins
  process.env.CORS_ORIGIN.split(",")
    .map(o => o.trim())
    .filter(Boolean)
    .forEach(o => corsOrigins.push(o));
} else if (process.env.APP_URL) {
  corsOrigins.push(process.env.APP_URL);
}

// In development, always allow localhost
if (process.env.NODE_ENV !== "production") {
  corsOrigins.push("http://localhost:5173");
  corsOrigins.push("http://localhost:3000");
  corsOrigins.push("http://127.0.0.1:5173");
}

// Fail closed: never reflect arbitrary origins on credentialed requests.
app.use(cors({
  credentials: true,
  origin: corsOrigins.length > 0 ? corsOrigins : false,
}));

app.use([
  "/api/payments/paystack/webhook", "/api/ota/payments/webhook",
], express.json({
  limit: "128kb",
  verify: (req, _res, buf) => { (req as any).rawBody = buf; },
}));
app.use(express.json({
  limit: "10mb",
  verify: (req, _res, buf) => {
    (req as any).rawBody = buf;
  },
}));
app.use(
  ["/api/whatsapp/webhook", "/api/whatsapp/twilio/webhook"],
  express.urlencoded({
    extended: false,
    limit: "1mb",
    verify: (req, _res, buf) => {
      (req as any).rawBody = buf;
    },
  }),
);
app.use(express.urlencoded({ extended: true, limit: "10mb" }));

app.use(
  clerkMiddleware((req) => ({
    publishableKey: publishableKeyFromHost(
      getClerkProxyHost(req) ?? "",
      process.env.CLERK_PUBLISHABLE_KEY,
    ),
  })),
);

// Abuse throttle. Signed-in callers are limited per account. Anonymous callers
// are limited per IP only when TRUST_PROXY_HOPS is set, because behind a proxy
// every visitor would otherwise share one address and lock each other out.
const apiBuckets = new Map<string, { count: number; resetAt: number }>();
setInterval(() => {
  const now = Date.now();
  for (const [key, bucket] of apiBuckets) if (now > bucket.resetAt) apiBuckets.delete(key);
}, 60_000).unref();
const throttleExempt = /^\/api\/(payments\/paystack\/webhook|ota\/payments\/webhook|ota\/duffel\/webhook\/|telegram\/webhook|whatsapp\/webhook|whatsapp\/twilio\/webhook)/;
app.use("/api", (req, res, next) => {
  if (req.method === "OPTIONS" || throttleExempt.test(req.originalUrl)) return next();
  let userId: string | null = null;
  try {
    userId = getAuth(req).userId;
  } catch {
    userId = null;
  }
  if (!userId && !proxyHops) return next();
  const key = userId ? `u:${userId}` : `ip:${req.ip}`;
  const limit = userId ? 900 : 400;
  const now = Date.now();
  const bucket = apiBuckets.get(key);
  if (!bucket || now > bucket.resetAt) {
    apiBuckets.set(key, { count: 1, resetAt: now + 60_000 });
    return next();
  }
  if (++bucket.count > limit) {
    res.setHeader("Retry-After", String(Math.ceil((bucket.resetAt - now) / 1000)));
    return res.status(429).json({ error: "Too many requests. Please slow down and try again shortly." });
  }
  return next();
});

app.use("/api", (req, res, next) => {
  // Provider callbacks authenticate separately and must settle independently of browser sessions.
  if (throttleExempt.test(req.originalUrl)) return next();
  return activeAccount(req, res, next);
});

app.use("/api/ota/v1", mobileOtaRouter(otaRouter));
app.use("/api", otaRouter);
// Retired demo/unsafe contracts fail closed instead of reaching the SPA fallback.
app.use(["/api/flights", "/api/hotels"], (_req, res) => {
  res.status(410).json({ error: "This travel endpoint has been replaced. Refresh the application to continue." });
});
app.use("/api", router);
app.use(mobileOtaError);
app.use("/api", (err: any, req: express.Request, res: express.Response, next: express.NextFunction) => {
  if (res.headersSent) return next(err);
  const status =
    err instanceof URIError
      ? 400
      : typeof err?.status === "number" && err.status >= 400 && err.status < 600
        ? err.status
        : typeof err?.statusCode === "number" && err.statusCode >= 400 && err.statusCode < 600
          ? err.statusCode
          : 500;
  if (status >= 500) {
    logger.error(
      { err, method: req.method, url: req.originalUrl?.split("?")[0] },
      "Unhandled API error",
    );
  }
  const message =
    status === 413
      ? "Request body is too large"
      : status === 415
        ? "Unsupported request encoding"
        : status === 400 && (err?.type === "entity.parse.failed" || err instanceof SyntaxError)
          ? "Malformed JSON request body"
          : status >= 500
            ? "An unexpected server error occurred. Please try again."
            : err?.message || "Request failed";
  return res.status(status).json({ error: message });
});

// --- Production: Serve frontend static files (Option B — single service) ---
if (process.env.NODE_ENV === "production") {
  const frontendDir = path.resolve("artifacts/raudah-travels/dist/public");

  // Permissive CSP for the SPA shell — must allow YouTube & Vimeo iframes
  const frontendCSP = [
    "default-src 'self'",
    "script-src 'self' 'unsafe-inline' 'unsafe-eval' https://clerk.raudahtravels.com https://clerk.flyraudah.com.ng https://*.clerk.accounts.dev https://*.clerk.dev https://challenges.cloudflare.com https://js.paystack.co https://static.cloudflareinsights.com https://cdn.jsdelivr.net",
    "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
    "font-src 'self' https://fonts.gstatic.com data:",
    "img-src 'self' data: blob: https: http:",
    "media-src 'self' https: blob:",
    "object-src blob:",
    "frame-src 'self' blob: https://www.youtube.com https://youtube.com https://player.vimeo.com https://challenges.cloudflare.com https://*.clerk.accounts.dev https://clerk.flyraudah.com.ng https://checkout.paystack.com",
    "connect-src 'self' data: blob: https: wss:",
    "worker-src 'self' blob:",
  ].join("; ");

  servePublicSite(app,frontendDir,frontendCSP,async () => {
    try {
      return await db.query.packagesTable.findMany({
        columns:{id:true,type:true,name:true,description:true,status:true,isActive:true,countdownEnabled:true,countdownExpiry:true},
        where:and(eq(packagesTable.status,"active"),eq(packagesTable.isActive,true)),
        orderBy:packagesTable.id,
      });
    } catch(error) {
      logger.warn("Search catalogue unavailable, serving static page metadata");
      throw error;
    }
  });
}

export default app;
