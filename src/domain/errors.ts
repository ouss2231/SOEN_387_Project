// Defines application error types that the HTTP layer translates into safe status codes and messages.

export class InvalidInputError extends Error {}
export class UnauthenticatedError extends Error {
  constructor(message = "Authentication is required.") { super(message); }
}
export class UnsupportedMediaTypeError extends Error {}
export class ForbiddenError extends Error {
  constructor() { super("You are not allowed to perform this operation."); }
}
export class NotFoundError extends Error {
  constructor() { super("The requested resource does not exist."); }
}
export class ConflictError extends Error {
  constructor(public readonly code: string, message: string) { super(message); }
}

export class DataUnavailableError extends Error {
  constructor(cause: unknown, message = "Lesson availability is temporarily unavailable.") {
    super(message, { cause });
  }
}
