import { type Result, ok, err } from "./result";
import { AppError } from "./errors";

/**
 * The shape every Server Action returns to the client. Built on the existing
 * `Result<T, E>` (`src/lib/result.ts`) rather than a parallel type — `E` is narrowed to a
 * plain `{code, message}` because thrown `AppError`s cannot cross the Server Action
 * boundary as objects (Next serializes thrown errors into an opaque digest in production).
 */
export type ActionResult<T> = Result<T, { code: string; message: string }>;

/**
 * Wraps a Server Action body so it never throws across the boundary. Every `AppError`
 * subclass (`ValidationError`, `NotFoundError`, `ConflictError`, `IllegalTransitionError`,
 * `UnauthorizedError`) maps to its `.code`/`.message`; anything else becomes a generic
 * `INTERNAL_ERROR` rather than leaking an unstructured exception to the client.
 */
export async function toActionResult<T>(run: () => Promise<T>): Promise<ActionResult<T>> {
  try {
    return ok(await run());
  } catch (error) {
    if (error instanceof AppError) {
      return err({ code: error.code, message: error.message });
    }
    console.error(error);
    return err({ code: "INTERNAL_ERROR", message: "Terjadi kesalahan, silakan coba lagi" });
  }
}
