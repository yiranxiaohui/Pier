/**
 * Edits between the diff formats a native handoff (1.87) meets: pi's display diff (`details.diff`,
 * `+<line> text` / `-<line> text` / ` <line> text`, hunks apart by ` ...`), unified diffs and
 * Codex's `apply_patch` envelope.
 */

export interface TextEdit {
	oldText: string;
	newText: string;
}

/** One hunk of a display diff, with the line numbers it shows. */
export interface DisplayHunk {
	oldStart: number;
	newStart: number;
	/** Lines prefixed with `+`, `-` or ` `, as in a unified diff body. */
	lines: string[];
}

const LINE = /^([+\- ]) *(\d+)(?: (.*))?$/;
const SEPARATOR = /^ +\.\.\.$/;

/** Hunks of a display diff; undefined when `diff` is not one. */
export function parseDisplayDiff(diff: string): DisplayHunk[] | undefined {
	const hunks: DisplayHunk[] = [];
	let current: DisplayHunk | undefined;
	// How far the new file's line numbers are ahead of the old file's, after the hunks so far.
	let offset = 0;
	const close = () => {
		if (!current) return;
		for (const line of current.lines) offset += line[0] === "+" ? 1 : line[0] === "-" ? -1 : 0;
		current = undefined;
	};
	for (const line of diff.split("\n")) {
		if (SEPARATOR.test(line)) {
			close();
			continue;
		}
		if (line.trim() === "") continue;
		const match = LINE.exec(line);
		if (!match) return undefined;
		const mark = match[1] as "+" | "-" | " ";
		const number = Number(match[2]);
		if (!current) {
			current =
				mark === "+"
					? { oldStart: Math.max(1, number - offset), newStart: number, lines: [] }
					: { oldStart: number, newStart: Math.max(1, number + offset), lines: [] };
			hunks.push(current);
		}
		current.lines.push(`${mark}${match[3] ?? ""}`);
	}
	return hunks.length ? hunks : undefined;
}

/** The replacements a set of hunks makes: each hunk's old lines (context and removed) become its new ones. */
export function hunkEdits(hunks: DisplayHunk[]): TextEdit[] {
	const edits: TextEdit[] = [];
	for (const hunk of hunks) {
		const old: string[] = [];
		const next: string[] = [];
		for (const line of hunk.lines) {
			const mark = line[0];
			const text = line.slice(1);
			if (mark !== "+") old.push(text);
			if (mark !== "-") next.push(text);
		}
		const oldText = old.join("\n");
		const newText = next.join("\n");
		if (oldText !== newText) edits.push({ oldText, newText });
	}
	return edits;
}

/** The content of a new file whose display diff adds every line, or undefined for other diffs. */
export function addedContent(hunks: DisplayHunk[]): string | undefined {
	if (hunks.length !== 1) return undefined;
	const [hunk] = hunks;
	if (!hunk || hunk.oldStart > 1 || !hunk.lines.every((line) => line.startsWith("+"))) return undefined;
	return `${hunk.lines.map((line) => line.slice(1)).join("\n")}\n`;
}

function lines(text: string): string[] {
	if (text === "") return [];
	return (text.endsWith("\n") ? text.slice(0, -1) : text).split("\n");
}

/** Hunks that replace each edit's old text by its new text, where the line numbers are not known. */
export function editHunks(edits: TextEdit[]): DisplayHunk[] {
	return edits.map((edit) => {
		const old = lines(edit.oldText);
		const next = lines(edit.newText);
		// Keep the lines both sides share at the start and the end as context.
		let start = 0;
		while (start < old.length && start < next.length && old[start] === next[start]) start++;
		let endOld = old.length;
		let endNew = next.length;
		while (endOld > start && endNew > start && old[endOld - 1] === next[endNew - 1]) {
			endOld--;
			endNew--;
		}
		return {
			oldStart: 1,
			newStart: 1,
			lines: [
				...old.slice(0, start).map((l) => ` ${l}`),
				...old.slice(start, endOld).map((l) => `-${l}`),
				...next.slice(start, endNew).map((l) => `+${l}`),
				...old.slice(endOld).map((l) => ` ${l}`),
			],
		};
	});
}

/** A unified diff body (`@@ -a,b +c,d @@` hunks, no file headers). */
export function unifiedDiff(hunks: DisplayHunk[]): string {
	const out: string[] = [];
	for (const hunk of hunks) {
		const oldCount = hunk.lines.filter((l) => !l.startsWith("+")).length;
		const newCount = hunk.lines.filter((l) => !l.startsWith("-")).length;
		const oldStart = oldCount ? hunk.oldStart : Math.max(0, hunk.oldStart - 1);
		const newStart = newCount ? hunk.newStart : Math.max(0, hunk.newStart - 1);
		out.push(`@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`, ...hunk.lines);
	}
	return out.length ? `${out.join("\n")}\n` : "";
}

/** A pi display diff of hunks (the format clients render). */
export function displayDiff(hunks: DisplayHunk[]): string {
	const width = Math.max(1, ...hunks.map((h) => String(Math.max(h.oldStart, h.newStart) + h.lines.length).length));
	const out: string[] = [];
	for (const [index, hunk] of hunks.entries()) {
		if (index > 0) out.push(` ${"".padStart(width, " ")} ...`);
		let oldLine = hunk.oldStart;
		let newLine = hunk.newStart;
		for (const line of hunk.lines) {
			const mark = line[0];
			const text = line.slice(1);
			if (mark === "+") out.push(`+${String(newLine++).padStart(width, " ")} ${text}`);
			else if (mark === "-") out.push(`-${String(oldLine++).padStart(width, " ")} ${text}`);
			else {
				out.push(` ${String(oldLine++).padStart(width, " ")} ${text}`);
				newLine++;
			}
		}
	}
	return out.join("\n");
}

/** Codex's `apply_patch` input that changes one file. */
export function applyPatchInput(path: string, change: { content: string } | { hunks: DisplayHunk[] }): string {
	const body: string[] = [];
	if ("content" in change) {
		body.push(`*** Add File: ${path}`, ...lines(change.content).map((l) => `+${l}`));
	} else {
		body.push(`*** Update File: ${path}`);
		for (const hunk of change.hunks) body.push("@@", ...hunk.lines);
	}
	return `*** Begin Patch\n${body.join("\n")}\n*** End Patch\n`;
}
