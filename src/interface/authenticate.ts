// Verifies Bearer access tokens and attaches the trusted caller to each protected request.

import type { RequestHandler } from "express";
import type { TokenProvider } from "../domain/auth";
import { UnauthenticatedError } from "../domain/errors";

export function authenticate(tokens: TokenProvider): RequestHandler {
  return (request, response, next) => {
    const header = request.get("authorization");
    if (!header || header.length > 8192 || !/^Bearer [^\s]+$/i.test(header)) {
      throw new UnauthenticatedError();
    }
    response.locals.caller = tokens.verify(header.slice(7));
    next();
  };
}
