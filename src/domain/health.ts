// Defines the dependency check used by readiness without coupling the HTTP interface to PostgreSQL.

export interface ReadinessCheck {
  check(): Promise<void>;
}
