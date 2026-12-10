import type { AcpPromptUsage } from "./acp/protocol.ts";

/** Token counts for one Pi message. */
export interface TokenCounts {
	input: number;
	cacheRead: number;
	cacheWrite: number;
	output: number;
	reasoning?: number;
}

/**
 * The share of the earlier context that `agy` read from cache, as measured on
 * the latest finished turn. It starts at 0, because a new session has nothing
 * in cache yet.
 */
export class CacheShare {
	value = 0;
}

interface ModelCall {
	/** Context tokens after the call: its prompt and its response. */
	context: number;
	/** Context tokens before the call, which `agy` may read from cache; undefined when not known. */
	before?: number;
}

function zero(): TokenCounts {
	return { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 };
}

function clamp(value: number, max: number): number {
	return Math.min(Math.max(value, 0), Math.max(max, 0));
}

/**
 * Splits the token usage of one `agy` turn across the Pi messages it produces.
 *
 * `agy` reports the context size after each model call, but the input, cache
 * and output counts only when a prompt request ends, added up over all of its
 * calls. Pi saves a message for each tool call before then. A tool call message
 * therefore gets an estimated split of its call's context, and the message that
 * ends the turn gets the exact totals minus those estimates, capped so that its
 * counts add up to its own context size. The messages then add up to what `agy` reported, and each message's
 * counts add up to its context size, which Pi reads as the context in use.
 */
export class TurnUsage {
	private readonly calls: ModelCall[] = [];
	/** How many calls, from the start, a message has already reported. */
	private reportedCalls = 0;
	private readonly reported = zero();
	private totals?: TokenCounts;
	private readonly share: CacheShare;

	constructor(share: CacheShare) {
		this.share = share;
	}

	/** Record a model call from a usage update. */
	addCall(context: number, before: number | undefined): void {
		this.calls.push({ context, before });
	}

	/** Add the usage of a finished prompt request. A steered turn has one request per steering prompt. */
	addResult(usage: AcpPromptUsage): void {
		const totals = (this.totals ??= zero());
		totals.input += usage.inputTokens ?? 0;
		totals.cacheRead += usage.cachedReadTokens ?? 0;
		totals.cacheWrite += usage.cachedWriteTokens ?? 0;
		totals.output += usage.outputTokens ?? 0;
		if (usage.thoughtTokens !== undefined) totals.reasoning = (totals.reasoning ?? 0) + usage.thoughtTokens;
	}

	/**
	 * Counts for a message that ends at a tool call. A model call that asks
	 * for several tools yields one message per tool; only the first reports
	 * the call, so the context is not counted twice.
	 */
	toolCallCounts(): TokenCounts {
		const call = this.calls.at(-1);
		if (!call || this.reportedCalls === this.calls.length) return zero();
		this.reportedCalls = this.calls.length;
		// Without the earlier context, the whole context is the most that can come from cache.
		const cacheRead = clamp(Math.round(this.share.value * (call.before ?? call.context)), call.context);
		const counts = { input: call.context - cacheRead, cacheRead, cacheWrite: 0, output: 0 };
		this.reported.input += counts.input;
		this.reported.cacheRead += counts.cacheRead;
		return counts;
	}

	/** Counts for the message that ends the turn. */
	finalCounts(): TokenCounts {
		const totals = this.totals;
		// agy sent no usage for this turn, so estimate this message the same way as a tool call message.
		if (!totals) return this.toolCallCounts();
		this.measureShare(totals);
		const rest = {
			input: totals.input - this.reported.input,
			cacheRead: totals.cacheRead - this.reported.cacheRead,
			cacheWrite: totals.cacheWrite - this.reported.cacheWrite,
			output: totals.output - this.reported.output,
		};
		const call = this.calls.length > this.reportedCalls ? this.calls.at(-1) : undefined;
		const context = call?.context ?? Math.max(0, rest.input + rest.cacheRead + rest.cacheWrite + rest.output);
		const output = clamp(rest.output, context);
		const cacheWrite = clamp(rest.cacheWrite, context - output);
		const cacheRead = clamp(rest.cacheRead, context - output - cacheWrite);
		const counts: TokenCounts = { input: context - output - cacheWrite - cacheRead, cacheRead, cacheWrite, output };
		if (totals.reasoning !== undefined) counts.reasoning = totals.reasoning;
		return counts;
	}

	/** Set the shared cache share from this turn's cache reads, when every call's earlier context is known. */
	private measureShare(totals: TokenCounts): void {
		let before = 0;
		for (const call of this.calls) {
			// A call with unknown earlier context, such as the first one after a session is resumed, cannot be measured.
			if (call.before === undefined) return;
			before += call.before;
		}
		if (before > 0) this.share.value = Math.min(1, totals.cacheRead / before);
	}
}
