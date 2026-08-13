export class AppError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly cause?: unknown,
  ) {
    super(message);
    this.name = "AppError";
  }
}

export class ValidationError extends AppError {
  constructor(message: string, cause?: unknown) {
    super("VALIDATION_ERROR", message, cause);
  }
}

export class NotFoundError extends AppError {
  constructor(resource: string, id: string) {
    super("NOT_FOUND", `${resource} not found: ${id}`);
  }
}

export class ConflictError extends AppError {
  constructor(message: string, cause?: unknown) {
    super("CONFLICT", message, cause);
  }
}

export class IllegalTransitionError extends AppError {
  constructor(from: string, to: string) {
    super("ILLEGAL_TRANSITION", `Illegal transition from '${from}' to '${to}'`);
  }
}

export class UnauthorizedError extends AppError {
  constructor(message = "Unauthorized") {
    super("UNAUTHORIZED", message);
  }
}

/** Too many requests (Fase 15). `retryAfterSeconds` becomes the `Retry-After` header. */
export class RateLimitError extends AppError {
  constructor(
    public readonly retryAfterSeconds: number,
    message = "Terlalu banyak permintaan, coba lagi nanti",
  ) {
    super("RATE_LIMITED", message);
  }
}
