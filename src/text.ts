import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";

export function sha256(text: string): string {
	return createHash("sha256").update(text).digest("hex");
}

/** Start of the UTF-8 character that contains byte `index`. */
export function charStart(buffer: Buffer, index: number): number {
	let start = Math.min(Math.max(index, 0), buffer.length);
	// Bytes of the form 0b10xxxxxx continue a multi-byte character.
	while (start > 0 && start < buffer.length && ((buffer[start] ?? 0) & 0xc0) === 0x80) start--;
	return start;
}

/** The 1-based number of the line that contains byte `index`. */
export function lineAt(buffer: Buffer, index: number): number {
	let line = 1;
	for (let i = buffer.indexOf(10); i !== -1 && i < index; i = buffer.indexOf(10, i + 1)) line++;
	return line;
}

/** Write a file whose name identifies its content, unless it exists already. */
export function writeOnce(file: string, data: string | Buffer): void {
	if (fs.existsSync(file)) return;
	fs.mkdirSync(path.dirname(file), { recursive: true });
	const temp = `${file}.${process.pid}.tmp`;
	fs.writeFileSync(temp, data);
	fs.renameSync(temp, file);
}
