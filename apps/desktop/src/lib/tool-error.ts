// biome-ignore lint/suspicious/noControlCharactersInRegex: strip terminal colors from the summary only.
const COLOR = /\x1b\[[0-9;:]*m/g;

/** Pick a diagnostic for the collapsed card without changing the output shown in details. */
export function toolErrorLine(output: string): string {
	const lines = output.split(/\r\n?|\n/);
	let last = "";
	let exit = "";
	for (let i = lines.length - 1; i >= 0; i--) {
		const line = lines[i]?.replace(COLOR, "").trim();
		if (!line) continue;
		// Codex and pi append this after the command's own output.
		if (/^(?:command|process) exited with (?:code|status) -?\d+$/i.test(line)) {
			exit ||= line;
			continue;
		}
		// A Python exception ends its traceback; a JS error often has stack frames below it.
		if (/^(?:[\w.]*?(?:error|exception)|fatal|panic|错误|异常)\s*[:：]/i.test(line)) return line;
		last ||= line;
	}
	return last || exit;
}
