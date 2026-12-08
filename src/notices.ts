/**
 * `agy` reports some failures as text in the reply, on a line of its own that
 * starts with a plain `⚠` (models usually write the emoji form `⚠️`): quota
 * and account errors end the turn, and retry notices such as
 * `⚠ API error (attempt 1): ...` are noise. This filter holds back text at the
 * start of a line until it can tell whether the line is such a notice. Only
 * `agy`'s own wording counts, so a reply line such as "⚠ You must sign in to
 * npm first" stays text.
 */

const RETRY_LINE = /^\s*⚠\s*API error\s*\(attempt\s+\d+\):\s*(.*)$/iu;
/** A retry notice for one of these errors means the quota is used up. */
const QUOTA_ERROR = /RESOURCE_EXHAUSTED|\b429\b|quota/iu;
const NOTICE_LINE = /^\s*⚠(?!\uFE0F)\s*(.*)$/u;
/** `agy`'s wording for a missing or expired sign-in. */
export const SIGN_IN_ERROR = /authentication\s+required|oauth\s+session\s+expired/iu;
const ERROR_NOTICE = new RegExp(
	[
		String.raw`^RESOURCE_EXHAUSTED\b`,
		String.raw`^(?:\w+\s+)?quota\s+(?:reached|exceeded|exhausted)\b`,
		String.raw`^(?:you\s+have\s+)?exhausted\s+your\s+capacity\b`,
		String.raw`^(?:usage|rate)[\s_-]?limit\s+(?:reached|exceeded)\b`,
		String.raw`^too\s+many\s+requests\b`,
		String.raw`^this\s+service\s+has\s+been\s+disabled\b`,
		String.raw`^your\s+account\s+(?:has\s+been\s+)?(?:disabled|suspended)\b`,
		String.raw`^(?:error:\s*)?(?:${SIGN_IN_ERROR.source})\b`,
	].join("|"),
	"iu",
);

export class NoticeFilter {
	private held = "";
	private atLineStart = true;
	/** The error notice, once one has been seen. */
	error?: string;

	/** Feed reply text; returns the text that is safe to show. */
	push(chunk: string): string {
		if (this.error) return "";
		let input = this.held + chunk;
		this.held = "";
		let out = "";
		while (input) {
			if (!this.atLineStart) {
				const newline = input.indexOf("\n");
				if (newline === -1) {
					out += input;
					return out;
				}
				out += input.slice(0, newline + 1);
				input = input.slice(newline + 1);
				this.atLineStart = true;
				continue;
			}
			const trimmed = input.trimStart();
			if (trimmed && !trimmed.startsWith("⚠")) {
				this.atLineStart = false;
				continue;
			}
			const newline = input.indexOf("\n");
			if (newline === -1) {
				// Wait for the rest of the line, or for text that rules out a notice.
				this.held = input;
				return out;
			}
			const line = input.slice(0, newline);
			input = input.slice(newline + 1);
			if (this.classify(line)) return out;
			if (!RETRY_LINE.test(line)) out += `${line}\n`;
		}
		return out;
	}

	/** Release held text at the end of the reply. */
	flush(): string {
		const rest = this.held;
		this.held = "";
		if (!rest || this.error || this.classify(rest) || RETRY_LINE.test(rest)) return "";
		return rest;
	}

	/** Record the line as the error if it is an error notice. */
	private classify(line: string): boolean {
		const retry = RETRY_LINE.exec(line);
		const message = retry ? retry[1] : NOTICE_LINE.exec(line)?.[1];
		if (message === undefined) return false;
		const isError = retry ? QUOTA_ERROR.test(message) : ERROR_NOTICE.test(message.trim());
		if (isError) this.error = message.trim();
		return isError;
	}
}
