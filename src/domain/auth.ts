// Validates login credentials, requests access tokens, and checks the current user's account and role.

import { randomUUID } from "node:crypto";
import { InvalidInputError, UnauthenticatedError } from "./errors";

export type Role = "LEARNER" | "ADMIN";
export interface Caller { userId: string; role: Role }
export interface UserProfile extends Caller { email: string }

export interface UserAccount extends UserProfile { passwordHash: string }
export interface UserRepository {
  findByEmail(email: string): Promise<UserAccount | null>;
  findById(id: string): Promise<UserProfile | null>;
}
export interface PasswordHasher {
  hash(password: string): Promise<string>;
  verify(password: string, encoded: string): Promise<boolean>;
}
export interface TokenProvider {
  issue(caller: Caller): { accessToken: string; expiresIn: number };
  verify(token: string): Caller;
}

export class AuthService {
  private dummyHash?: Promise<string>;
  constructor(
    private readonly users: UserRepository,
    private readonly passwords: PasswordHasher,
    private readonly tokens: TokenProvider,
  ) {}

  async login(input: unknown) {
    if (!input || typeof input !== "object" || Array.isArray(input)) {
      throw new InvalidInputError("A valid email and password are required.");
    }
    const body = input as Record<string, unknown>;
    
    if (Object.keys(body).some((key) => key !== "email" && key !== "password") ||
        typeof body.email !== "string" || body.email.length > 320 ||
        !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(body.email.trim()) ||
        typeof body.password !== "string" || [...body.password].length < 1 ||
        [...body.password].length > 256) {
      throw new InvalidInputError("A valid email and password are required.");
    }
    const user = await this.users.findByEmail(body.email.trim().toLowerCase());
    // Still perform password derivation for an unknown email, rather than failing immediately.
    const encoded = user?.passwordHash ?? await (this.dummyHash ??= this.passwords.hash(randomUUID()));

    const valid = await this.passwords.verify(body.password, encoded);
    if (!user || !valid) throw new UnauthenticatedError("Invalid email or password.");
    
    return { ...this.tokens.issue(user), tokenType: "Bearer" as const };
  }

  async currentUser(caller: Caller | undefined): Promise<UserProfile> {
    if (!caller) throw new UnauthenticatedError();
    const user = await this.users.findById(caller.userId);
    if (!user || user.role !== caller.role) throw new UnauthenticatedError();
    return user;
  }
}
