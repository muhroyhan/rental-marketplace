import type { z } from "zod";
import { ValidationError } from "@/lib/errors";

/**
 * Parse a request's query string with the endpoint's schema.
 *
 * `.strict()` on those schemas means an unknown parameter is an error rather than something
 * quietly dropped. That is the point: a client sending `?limt=20` should be told, not served a
 * silently unfiltered page — and it is what lets the contract test prove the published spec
 * and the runtime validator are the same object.
 */
export function parseQuery<T extends z.ZodType>(req: Request, schema: T): z.output<T> {
  const url = new URL(req.url);
  const raw: Record<string, string> = {};
  for (const [key, value] of url.searchParams) raw[key] = value;

  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const where = issue?.path.length ? `${issue.path.join(".")}: ` : "";
    throw new ValidationError(`${where}${issue?.message ?? "Query tidak valid"}`);
  }
  return parsed.data;
}

/**
 * Parse a JSON request body with the endpoint's schema.
 *
 * Returns the raw parsed JSON alongside the validated value: `withIdempotency` hashes the RAW
 * body, so a replay is judged on what the client actually sent rather than on what validation
 * turned it into — two different payloads that normalise to the same value are still two
 * different requests.
 */
export async function parseBody<T extends z.ZodType>(
  req: Request,
  schema: T,
): Promise<{ value: z.output<T>; raw: unknown }> {
  let raw: unknown;
  try {
    raw = await req.json();
  } catch {
    throw new ValidationError("Body harus berupa JSON yang valid");
  }

  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const where = issue?.path.length ? `${issue.path.join(".")}: ` : "";
    throw new ValidationError(`${where}${issue?.message ?? "Body tidak valid"}`);
  }
  return { value: parsed.data, raw };
}

/** Same contract for path parameters, which Next hands over already destructured. */
export function parseParams<T extends z.ZodType>(raw: unknown, schema: T): z.output<T> {
  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    throw new ValidationError(parsed.error.issues[0]?.message ?? "Parameter tidak valid");
  }
  return parsed.data;
}
