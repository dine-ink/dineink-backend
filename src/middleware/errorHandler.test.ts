import { afterEach, describe, expect, it, vi } from "vitest";
import { errorHandler } from "./errorHandler";
import { ApiError } from "../shared/apiError";

const run = (err: unknown) => {
  const res: any = {
    headersSent: false,
    statusCode: 0,
    body: undefined as unknown,
    status(code: number) {
      this.statusCode = code;
      return this;
    },
    json(body: unknown) {
      this.body = body;
      return this;
    },
  };
  const req: any = { method: "POST", originalUrl: "/api/auth/login" };
  errorHandler(err, req, res, vi.fn());
  return res;
};

afterEach(() => {
  vi.restoreAllMocks();
});

describe("errorHandler", () => {
  it("forwards an ApiError as raised", () => {
    const res = run(new ApiError(429, "ACCOUNT_LOCKED", "Locked."));
    expect(res.statusCode).toBe(429);
    expect(res.body).toMatchObject({ success: false, code: "ACCOUNT_LOCKED", message: "Locked." });
  });

  // A Prisma error's message carries the source file, line and query text.
  // None of that may reach a sign-in card; the person needs to know the
  // service is down, not where in auth.service.ts the query lives.
  it("turns a database connection failure into a plain 503", () => {
    const prismaError = Object.assign(
      new Error(
        "\nInvalid `prisma.user.findFirst()` invocation in C:\\dineink-backend\\src\\modules\\auth\\auth.service.ts:54:34\n\nCan't reach database server at `localhost:5435`",
      ),
      { code: "P1001", clientVersion: "6.0.0", name: "PrismaClientKnownRequestError" },
    );
    const res = run(prismaError);
    expect(res.statusCode).toBe(503);
    expect(res.body).toEqual({
      success: false,
      code: "DATABASE_UNAVAILABLE",
      message: "The server cannot reach its database right now. Please try again in a moment.",
    });
    expect(JSON.stringify(res.body)).not.toContain("auth.service.ts");
  });

  // What the pg driver adapter actually throws when the container is down:
  // Prisma's known-request error class, but with the socket code passed
  // through untranslated. Reproduced against a closed port on 2026-09-12.
  it("recognises the driver adapter's raw socket code", () => {
    const res = run(
      Object.assign(new Error("\nInvalid `prisma.user.findFirst()` invocation"), {
        name: "PrismaClientKnownRequestError",
        code: "ECONNREFUSED",
        clientVersion: "7.8.0",
        meta: { modelName: "User" },
      }),
    );
    expect(res.statusCode).toBe(503);
    expect(res.body).toMatchObject({ code: "DATABASE_UNAVAILABLE" });
  });

  it("recognises Postgres connection and shutdown states", () => {
    for (const code of ["08006", "08001", "57P01", "57P03", "53300"]) {
      const res = run(Object.assign(new Error("db"), { code, clientVersion: "7.8.0" }));
      expect(res.statusCode, code).toBe(503);
    }
    // Ordinary SQL errors are not outages.
    vi.spyOn(console, "error").mockImplementation(() => {});
    expect(run(Object.assign(new Error("db"), { code: "42703", clientVersion: "7.8.0" })).statusCode).toBe(500);
  });

  it("treats the client's initialization error the same way", () => {
    const res = run(
      Object.assign(new Error("Can't reach database server"), {
        name: "PrismaClientInitializationError",
        clientVersion: "6.0.0",
      }),
    );
    expect(res.statusCode).toBe(503);
    expect(res.body).toMatchObject({ code: "DATABASE_UNAVAILABLE" });
  });

  it("still maps a unique-constraint violation to 409", () => {
    const res = run(Object.assign(new Error("Unique"), { code: "P2002", meta: { target: ["email"] } }));
    expect(res.statusCode).toBe(409);
    expect(res.body).toMatchObject({ code: "DUPLICATE", message: "That email is already in use." });
  });

  it("hides an unexpected error behind a correlation id", () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const res = run(new Error("secret internals"));
    expect(res.statusCode).toBe(500);
    expect(res.body).toMatchObject({ code: "INTERNAL_ERROR" });
    expect(JSON.stringify(res.body)).not.toContain("secret internals");
    expect(typeof res.body.correlationId).toBe("string");
  });
});
