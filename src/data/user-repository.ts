// Loads user accounts from PostgreSQL for login and profile checks using parameterized SQL.

import type { Pool } from "pg";
import type { Role, UserAccount, UserProfile, UserRepository } from "../domain/auth";
import { DataUnavailableError } from "../domain/errors";

interface UserRow { id: string; email: string; role: Role; password_hash: string }
export class PostgresUserRepository implements UserRepository {
  constructor(private readonly database: Pool) {}

  async findByEmail(email: string): Promise<UserAccount | null> {
    try {
      const { rows } = await this.database.query<UserRow>(
        "SELECT id, email, password_hash, role FROM users WHERE email = $1", [email],
      );
      const row = rows[0];
      return row ? { userId: row.id, email: row.email, role: row.role, passwordHash: row.password_hash } : null;
    } catch (error) {
      throw new DataUnavailableError(error, "Authentication service is temporarily unavailable.");
    }
  }

  async findById(id: string): Promise<UserProfile | null> {
    try {
      const { rows } = await this.database.query<Omit<UserRow, "password_hash">>(
        "SELECT id, email, role FROM users WHERE id = $1", [id],
      );
      const row = rows[0];
      return row ? { userId: row.id, email: row.email, role: row.role } : null;
    } catch (error) {
      throw new DataUnavailableError(error, "Authentication service is temporarily unavailable.");
    }
  }
}
