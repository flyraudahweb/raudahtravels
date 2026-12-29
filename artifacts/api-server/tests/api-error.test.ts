import { expect, it, vi } from "vitest";
import type { Request, Response } from "express";
import { DrizzleQueryError } from "drizzle-orm/errors";
import { apiError } from "../src/middlewares/apiError";
import { logger } from "../src/lib/logger";

vi.mock("../src/lib/logger", () => ({ logger: { error: vi.fn() } }));

it("excludes bound values, exception text and request data from failure logs and responses", () => {
  const secret = "SYNTHETIC_PRIVATE_PASSPORT";
  const failure = new DrizzleQueryError("insert example", [secret], new Error(secret));
  const req = { id: 42, method: "POST", route: { path: "/bookings/:id" },
    originalUrl: "/bookings/" + secret, body: { passportNumber: secret } } as unknown as Request;
  const res = { status: vi.fn().mockReturnThis(), json: vi.fn() };
  apiError(failure, req, res as unknown as Response, vi.fn());
  expect(logger.error).toHaveBeenCalledWith({
    requestId: 42, method: "POST", route: "/bookings/:id", status: 500,
  }, "Unhandled API error");
  expect(res.status).toHaveBeenCalledWith(500);
  expect(res.json).toHaveBeenCalledWith({error: "An unexpected server error occurred. Please try again."});
});
