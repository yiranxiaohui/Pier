import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	applyLoginShellPath,
	mergePath,
	parseShellPath,
	RESOLVING_ENV_VAR,
	readLoginShellPath,
	withoutShellSessionLinks,
} from "../src/login-shell-path.ts";

const posix = process.platform !== "win32";

describe("login shell PATH helpers", () => {
	it("puts the login shell's entries first and keeps the inherited ones after them", () => {
		expect(mergePath("/a:/b:/a", "/b:/c::/d", ":")).toBe("/a:/b:/c:/d");
		expect(mergePath(undefined, "/c", ":")).toBe("/c");
	});

	it("reads PATH between the markers, ignoring what startup files print", () => {
		const output = [
			"Welcome!",
			"__PIER_ENV_BEGIN__",
			"HOME=/home/u",
			"MYPATH=/nope",
			"PATH=/home/u/.bun/bin:/usr/bin",
			"__PIER_ENV_END__",
			"bye",
		].join("\n");
		expect(parseShellPath(output)).toBe("/home/u/.bun/bin:/usr/bin");
		expect(parseShellPath("PATH=/usr/bin")).toBeUndefined();
	});
});

describe.runIf(posix)("reading the login shell's PATH", () => {
	let root: string;
	beforeEach(() => {
		root = mkdtempSync(join(tmpdir(), "pier-shell-"));
	});
	afterEach(() => rmSync(root, { recursive: true, force: true }));

	/** A shell that adds to PATH like a profile would, then runs `-c`'s command (its 4th argument). */
	function fakeShell(body: string): string {
		const path = join(root, "fake-shell");
		writeFileSync(path, `#!/bin/sh\n${body}\nshift 3\neval "$1"\n`);
		chmodSync(path, 0o755);
		return path;
	}

	it("returns the PATH the shell's startup files set up", async () => {
		const shell = fakeShell(
			`[ "$1 $2 $3" = "-i -l -c" ] || exit 3\n[ "$${RESOLVING_ENV_VAR}" = 1 ] || exit 4\necho noise\nPATH="/home/u/.bun/bin:$PATH"; export PATH`,
		);
		const path = await readLoginShellPath({ shell, env: { PATH: "/usr/bin:/bin" } });
		expect(path).toBe("/home/u/.bun/bin:/usr/bin:/bin");
	});

	it("starts the shell without the entries an AppImage added", async () => {
		const shell = fakeShell("");
		const path = await readLoginShellPath({
			shell,
			env: { APPDIR: "/tmp/.mount_pier", PATH: "/tmp/.mount_pier/usr/bin:/usr/bin:/bin" },
		});
		expect(path).toBe("/usr/bin:/bin");
	});

	it("gives up on a shell that hangs or cannot start", async () => {
		const shell = fakeShell("sleep 10");
		expect(await readLoginShellPath({ shell, env: { PATH: "/usr/bin:/bin" }, timeoutMs: 200 })).toBeUndefined();
		expect(await readLoginShellPath({ shell: join(root, "missing"), env: {} })).toBeUndefined();
	});

	it("keeps the Node.js behind fnm's per-shell link after the link is gone", async () => {
		const node = join(root, "fnm", "node-versions", "v22.22.2", "installation");
		mkdirSync(join(node, "bin"), { recursive: true });
		const links = join(root, "state", "fnm_multishells");
		mkdirSync(links, { recursive: true });
		const link = join(links, "4242_1764460800000");
		symlinkSync(node, link);
		const nodeBin = join(realpathSync(node), "bin");
		// A link that is already gone, and every other entry, stay as they are.
		const gone = join(links, "1_1", "bin");
		expect(withoutShellSessionLinks(`${link}/bin:${gone}:/usr/bin`, ":")).toBe(`${nodeBin}:${gone}:/usr/bin`);

		const shell = fakeShell(`PATH="${link}/bin:$PATH"; export PATH`);
		const before = process.env.PATH;
		process.env.PATH = "/usr/bin:/bin";
		try {
			expect(await applyLoginShellPath({ shell, env: { PATH: "/usr/bin:/bin" } })).toEqual([nodeBin]);
			expect(process.env.PATH).toBe(`${nodeBin}:/usr/bin:/bin`);
		} finally {
			process.env.PATH = before;
		}
	});
});
