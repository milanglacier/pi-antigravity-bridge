import { isRecord } from "./acp/protocol.ts";

/** Custom session entry type that records which `agy` session saw which Pi history. */
export const BINDING_ENTRY_TYPE = "antigravity-binding";

/**
 * What one `agy` session has seen. `count` and `hash` identify a prefix of
 * Pi's conversation messages (see `prefixHashes`). A `dirty` record means the
 * session saw something Pi did not keep, such as an aborted reply, so it can
 * no longer continue any Pi history.
 */
export interface BindingRecord {
	v: 1;
	/** Pi session id that owns the `agy` session. */
	pi: string;
	/** `agy` session id. */
	agy: string;
	count: number;
	hash: string;
	/** Hash of the latest Pi instructions in the `agy` session's conversation. */
	instructions: string;
	/** Hash of the tool list the `agy` session has. */
	tools: string;
	dirty?: true;
}

export function isBindingRecord(value: unknown): value is BindingRecord {
	return (
		isRecord(value) &&
		value.v === 1 &&
		typeof value.pi === "string" &&
		typeof value.agy === "string" &&
		typeof value.count === "number" &&
		typeof value.hash === "string" &&
		typeof value.instructions === "string" &&
		typeof value.tools === "string"
	);
}

/** The minimal view of Pi's session entries that the tracker reads. */
export interface EntrySource {
	getSessionId(): string;
	getEntries(): ReadonlyArray<{ type: string; customType?: string; data?: unknown }>;
}

export type BindingPlan =
	/** Continue this `agy` session; Pi's messages from `record.count` on are new to it. */
	| { kind: "continue"; record: BindingRecord }
	/** Copy this `agy` session, which another Pi session owns, and continue the copy. */
	| { kind: "fork"; record: BindingRecord }
	/** No `agy` session has seen a prefix of this history: start one and replay. */
	| { kind: "replay" };

/**
 * Decides which `agy` session can continue a Pi history, and collects the
 * records that are written to Pi's session once a turn has been saved. One
 * tracker serves every Pi session in the process, such as in-process
 * subagents, so each Pi session reads only its own entries and records.
 */
export class BindingTracker {
	/** Entries of each open Pi session, by Pi session id. */
	private readonly sources = new Map<string, EntrySource>();
	/** Latest known state of every `agy` session this Pi process has used. */
	private readonly latest = new Map<string, BindingRecord>();
	/** Records waiting for their assistant message to be saved, by response id. */
	private readonly pending = new Map<string, BindingRecord>();

	addSource(source: EntrySource): void {
		this.sources.set(source.getSessionId(), source);
	}

	removeSource(piSessionId: string): void {
		this.sources.delete(piSessionId);
	}

	private persisted(piSessionId: string): BindingRecord[] {
		const records: BindingRecord[] = [];
		for (const entry of this.sources.get(piSessionId)?.getEntries() ?? []) {
			if (entry.type === "custom" && entry.customType === BINDING_ENTRY_TYPE && isBindingRecord(entry.data)) {
				records.push(entry.data);
			}
		}
		return records;
	}

	/**
	 * Find the longest recorded prefix of `hashes` whose `agy` session has not
	 * moved past it. A session owned by this Pi session is continued. A session
	 * owned by another Pi session (copied in by `/clone` or `/fork`) is forked,
	 * but only when this process knows its current state for certain.
	 */
	plan(piSessionId: string, hashes: readonly string[]): BindingPlan {
		const persisted = this.persisted(piSessionId);
		const latestInFile = new Map<string, BindingRecord>();
		for (const record of persisted) latestInFile.set(record.agy, record);
		const candidates = [...persisted, ...this.latest.values()].sort((a, b) => b.count - a.count);
		for (const record of candidates) {
			if (record.dirty || record.count >= hashes.length || hashes[record.count] !== record.hash) continue;
			const known = this.latest.get(record.agy);
			const current = known ?? (record.pi === piSessionId ? latestInFile.get(record.agy) : undefined);
			if (!current || current.dirty || current.count !== record.count || current.hash !== record.hash) continue;
			if (current.pi === piSessionId) return { kind: "continue", record: current };
			if (known) return { kind: "fork", record: current };
		}
		return { kind: "replay" };
	}

	/** Remember the new state of an `agy` session; it is saved with the assistant message `responseId`. */
	record(responseId: string, record: BindingRecord): void {
		this.latest.set(record.agy, record);
		this.pending.set(responseId, record);
	}

	/** Take the record waiting for an assistant message. */
	take(responseId: string | undefined): BindingRecord | undefined {
		if (!responseId) return undefined;
		const record = this.pending.get(responseId);
		this.pending.delete(responseId);
		return record;
	}

	/** Take every record of this Pi session still waiting, for saving at the end of an agent run. */
	takeAll(piSessionId: string): BindingRecord[] {
		const records: BindingRecord[] = [];
		for (const [responseId, record] of this.pending) {
			if (record.pi !== piSessionId) continue;
			records.push(record);
			this.pending.delete(responseId);
		}
		return records;
	}
}
