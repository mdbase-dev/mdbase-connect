import type { QueryResult, QueryResultRow } from "pg";

export interface DatabaseQueryable {
  query<R extends QueryResultRow = any>(text: string, values?: unknown[]): Promise<QueryResult<R>>;
}

export interface DatabaseConnection extends DatabaseQueryable {
  /** A migration may bound one query independently; pool/runtime defaults stay unchanged. */
  query<R extends QueryResultRow = any>(text: string, values?: unknown[], queryTimeoutMs?: number): Promise<QueryResult<R>>;
  release(destroy?: boolean): void;
}

export interface DatabasePool extends DatabaseQueryable {
  end(): Promise<void>;
  connect(): Promise<DatabaseConnection>;
  /**
   * Client counts for the heap gauge. Only the PostgreSQL pool has clients;
   * the in-memory database and test doubles leave it out.
   */
  stats?(): { total: number; idle: number; waiting: number };
}
