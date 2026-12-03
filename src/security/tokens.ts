// Signs short-lived JWT access tokens and verifies their signature, expiry, issuer, audience, and claims.

import jwt from "jsonwebtoken";
import type { Caller, TokenProvider } from "../domain/auth";
import { UnauthenticatedError } from "../domain/errors";

const issuer = "roadbook";
const audience = "roadbook-api";
const lifetime = 900;

export class JwtTokenProvider implements TokenProvider {
  private readonly key: Buffer;
  constructor(secret: string) {
    if (!/^[a-f0-9]{64}$/i.test(secret)) throw new Error("Invalid JWT signing key configuration.");
    this.key = Buffer.from(secret, "hex");
  }

  issue(caller: Caller) {
    return {
      accessToken: jwt.sign({ role: caller.role }, this.key, {
        algorithm: "HS256", subject: caller.userId, issuer, audience, expiresIn: lifetime,
      }),
      expiresIn: lifetime,
    };
  }

  verify(token: string): Caller {
    try {
      const claims = jwt.verify(token, this.key, {
        algorithms: ["HS256"], issuer, audience, maxAge: lifetime,
      });
      if (typeof claims === "string" || typeof claims.sub !== "string" ||
          !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(claims.sub) ||
          (claims.role !== "LEARNER" && claims.role !== "ADMIN") ||
          typeof claims.exp !== "number" || typeof claims.iat !== "number") {
        throw new UnauthenticatedError();
      }
      return { userId: claims.sub, role: claims.role };
    } catch {
      throw new UnauthenticatedError();
    }
  }
}
