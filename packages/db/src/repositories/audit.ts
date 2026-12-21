/**
 * Security-relevant actions (§7.1 audit_log): sign-ins, failed sign-ins,
 * password changes and deletions. Metadata must never hold secrets.
 */
import type { Executor } from "../client.js";
import { auditLog } from "../schema/index.js";

export type AuditEntry = typeof auditLog.$inferSelect;

export interface NewAuditEntry {
  readonly userId: string | null;
  readonly action: string;
  readonly entityType: string;
  readonly entityId: string | null;
  readonly metadata?: Record<string, unknown>;
  readonly ip: string | null;
}

export async function recordAudit(db: Executor, entry: NewAuditEntry): Promise<void> {
  await db.insert(auditLog).values({ ...entry, metadata: entry.metadata ?? {} });
}
