import { MdbaseError, mdbaseError } from "../errors.js";
import { revisionOf } from "../values.js";
import type { Receipt, RecordView } from "../plain.js";
import type { Problem } from "../wire.js";
export const include = { body: true, document: true, effective: true };
/** Source limit for a record or edit offered by a caller. Native readback
 * still has to be a complete witness when it arrives during a session. */
export function admitText(text: string): void {
    if (typeof text !== "string") throw mdbaseError("invalid_request", "record body must be text");
    if (text.length > 8 * 1024 * 1024)
        throw mdbaseError("invalid_request", "record session text exceeds the source budget", "record_session_budget");
}
export function complete(record: RecordView, id?: string): void {
    if (
        (id !== undefined && record.id !== id) ||
        typeof record.document !== "string" ||
        typeof record.body !== "string" ||
        revisionOf(record.document) !== record.revision
    ) {
        throw mdbaseError(
            "invalid_request",
            "record session needs actual complete, revision-consistent source and identity",
            "record_witness_required",
        );
    }
}
/** True when a record is held or has unresolved conflicts: what it reads as
 * here is not yet what the collection agrees on. */
export function isProtected(record: RecordView): boolean {
    return (
        record.state.hold !== undefined ||
        (record.state.unresolved !== undefined && record.state.unresolved !== 0)
    );
}
export function confirmed(record: RecordView): boolean {
    return record.state.state === "confirmed" && !isProtected(record);
}
/** Clone native data, never reconstruct source or invent confirmed metadata. */
export function copy<T extends RecordView | Receipt>(data: T): T {
    return structuredClone(data);
}
export function problem(error: unknown): Problem {
    if (error instanceof MdbaseError) return error.toProblem();
    if (
        error instanceof Error &&
        (error.name === "AbortError" || error.name === "TimeoutError")
    )
        return mdbaseError("cancelled", error.message).toProblem();
    return mdbaseError(
        "internal",
        error instanceof Error ? error.message : "record session failure",
    ).toProblem();
}
export function refusal(
    code: "conflict" | "outcome_unknown" | "unavailable" | "cancelled",
    message: string,
    reason: string,
): MdbaseError {
    return new MdbaseError({
        code,
        message,
        reason,
        recovery:
            code === "conflict"
                ? "resolve_conflict"
                : code === "outcome_unknown"
                  ? "resolve_outcome"
                  : "retry",
    });
}
/** The record's source before its body: its frontmatter as it is written.
 * Null when the body is not the end of the source. */
export function head(record: RecordView): string | null {
    const { document: source, body } = record;
    if (source === undefined || body === undefined || !source.endsWith(body)) return null;
    return source.slice(0, source.length - body.length);
}

/** A measurement can share text with an already measured set of witnesses.
 * Additional receipts never modify the session-owned measurement. */
export class RetainedBytes {
    private readonly texts = new Set<string>();
    constructor(private readonly prior?: RetainedBytes) {}

    text(text: string): number {
        if (this.texts.has(text) || this.prior?.texts.has(text)) return 0;
        this.texts.add(text);
        return text.length * 2;
    }

    record(record: RecordView): number {
        const { body, document, frontmatter, effective, ...metadata } = record;
        return this.data(metadata) + this.data(frontmatter) + (effective ? this.data(effective) : 0)
            + this.text(body ?? "") + this.text(head(record) ?? document ?? "");
    }

    receipt({ records = [], ...metadata }: Receipt, id: string): number {
        // A receipt may include cascading changes to other records. Only the
        // session's own record can be another copy of its source witness.
        const index = records.findIndex(record => record.id === id);
        const own = records[index];
        // A live Write is observable and mutable outside the session. Its
        // optional inline source must still be text when we observe it.
        if (own && ((own.body !== undefined && typeof own.body !== "string") ||
            (own.document !== undefined && typeof own.document !== "string")))
            throw mdbaseError("invalid_request", "The receipt's inline record source must be text.");
        const others = records.filter((_, i) => i !== index);
        return this.data(metadata) + this.data(others) + (own ? this.record(own) : 0);
    }

    data(value: object): number {
        let bytes = 0;
        // Share text across projections, but charge repetitions within an
        // array or field map: one small reservation cannot hold arbitrarily
        // many copies of a large field value.
        const inProjection = new Set<string>();
        const structure = JSON.stringify(value, (_key, v: unknown) => {
            if (typeof v === "string") {
                bytes += inProjection.has(v) ? v.length * 2 : this.text(v);
                inProjection.add(v);
                return "";
            }
            if (v instanceof Map) return [...v];
            if (v instanceof Uint8Array) {
                bytes += v.byteLength;
                return null;
            }
            return typeof v === "bigint" ? v.toString() : v;
        });
        return bytes + structure.length * 2;
    }
}
export function timeout(value: number | undefined): number {
    const n = value ?? 30_000;
    if (!Number.isSafeInteger(n) || n < 1 || n > 120_000)
        throw mdbaseError(
            "invalid_request",
            "record session timeout must be 1..120000ms",
            "invalid_timeout",
        );
    return n;
}
