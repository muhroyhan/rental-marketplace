import { AppError, RateLimitError } from "@/lib/errors";

/**
 * The one place `/api/v1` turns an outcome into an HTTP response.
 *
 * Routes never build a `Response` themselves, for the same reason they never resolve their own
 * actor: the mapping from domain error to status code is a contract detail that the OpenAPI
 * spec has to agree with, and one table is checkable where fifteen scattered `new Response`
 * calls are not.
 */
const STATUS_BY_CODE: Record<string, number> = {
  VALIDATION_ERROR: 400,
  UNAUTHORIZED: 401,
  NOT_FOUND: 404,
  CONFLICT: 409,
  ILLEGAL_TRANSITION: 409,
  RATE_LIMITED: 429,
};

export type ApiErrorBody = { error: { code: string; message: string } };

export function apiError(code: string, message: string, status?: number): Response {
  return Response.json(
    { error: { code, message } } satisfies ApiErrorBody,
    { status: status ?? STATUS_BY_CODE[code] ?? 500 },
  );
}

/**
 * Money is `bigint` throughout the domain and `JSON.stringify` throws on it outright. Every
 * amount crosses this boundary as a decimal STRING — never a JS number, which would silently
 * lose precision above 2^53 and turn a rounding bug into a money bug.
 */
function serialise(value: unknown): unknown {
  if (typeof value === "bigint") return value.toString();
  if (value instanceof Date) return value.toISOString();
  if (Array.isArray(value)) return value.map(serialise);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, serialise(v)]));
  }
  return value;
}

export function apiOk(data: unknown, init?: ResponseInit): Response {
  return Response.json(serialise(data), init);
}

/**
 * Wraps a route body so a thrown `AppError` becomes its documented status instead of a 500,
 * and anything else becomes an opaque 500 rather than leaking a stack trace to the client.
 * Mirrors `toActionResult`'s contract on the Server Action side — same errors, same codes,
 * different transport.
 */
export async function withApiErrorHandling(run: () => Promise<Response>): Promise<Response> {
  try {
    return await run();
  } catch (error) {
    /**
     * A 429 without `Retry-After` tells the client to back off but not by how much, which in
     * practice means it retries immediately and stays limited. The header is the only part of
     * a rate limit response a well-behaved client can act on.
     */
    if (error instanceof RateLimitError) {
      const response = apiError(error.code, error.message);
      response.headers.set("Retry-After", String(error.retryAfterSeconds));
      return response;
    }
    if (error instanceof AppError) return apiError(error.code, error.message);
    console.error(error);
    return apiError("INTERNAL_ERROR", "Terjadi kesalahan, silakan coba lagi", 500);
  }
}
