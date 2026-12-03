// Defines login and current-profile HTTP endpoints, including JSON parsing and token protection.

import express, { Router } from "express";
import type { AuthService, TokenProvider } from "../domain/auth";
import { UnsupportedMediaTypeError } from "../domain/errors";
import { authenticate } from "./authenticate";

export function authRoutes(service: AuthService, tokens: TokenProvider): Router {
  const router = Router();
  router.use((_request, response, next) => {
    response.set("Cache-Control", "no-store");
    next();
  });
  router.post("/login", (request, _response, next) => {
    if (!request.is("application/json")) throw new UnsupportedMediaTypeError();
    next();
  }, express.json({ limit: "8kb" }), async (request, response) => {
    response.status(200).json(await service.login(request.body));
  });
  router.get("/me", authenticate(tokens), async (_request, response) => {
    response.status(200).json(await service.currentUser(response.locals.caller));
  });
  return router;
}
