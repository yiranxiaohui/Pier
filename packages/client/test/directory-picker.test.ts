import type { HostInfo } from "@pier/protocol";
import { describe, expect, it, vi } from "vitest";
import { PierClient } from "../src/client.ts";
import { canListDrives, readDirectoryPage, WINDOWS_DRIVES } from "../src/directory-picker.ts";

const windows: HostInfo = {
	hostId: "peer",
	hostName: "Windows PC",
	version: "dev",
	protocolVersion: "1.82",
	platform: "win32",
	piVersion: "",
	agentDir: "C:\\Users\\me\\.pi",
};

describe("workspace drive navigation", () => {
	it("goes up from a drive root to This PC and opens a different drive", async () => {
		const client = new PierClient({ url: "ws://localhost", client: { name: "test", version: "dev" } });
		vi.spyOn(client, "host", "get").mockReturnValue(windows);
		const request = vi.spyOn(client, "request");
		const root = { path: "C:\\", home: "C:\\Users\\me", separator: "\\", entries: [] };
		request.mockResolvedValueOnce(root);
		const page = await readDirectoryPage(client, root.path);
		expect(request).toHaveBeenCalledExactlyOnceWith("host.listDirectories", { path: root.path });
		expect(page.parent).toBe(WINDOWS_DRIVES);

		request.mockResolvedValueOnce({ drives: ["C:\\", "D:\\"] });
		const overview = await readDirectoryPage(client, page.parent);
		expect(request).toHaveBeenLastCalledWith("host.listDrives");
		expect(overview.directory).toBeUndefined();
		expect(overview.entries.map((entry) => entry.path)).toEqual(["C:\\", "D:\\"]);

		request.mockResolvedValueOnce({ ...root, path: "D:\\" });
		const selected = await readDirectoryPage(client, overview.entries[1]?.path);
		expect(request).toHaveBeenLastCalledWith("host.listDirectories", { path: "D:\\" });
		expect(selected.directory?.path).toBe("D:\\");
	});

	it("offers drive navigation only for Windows hosts that can enumerate drives", () => {
		expect(canListDrives(windows)).toBe(true);
		expect(canListDrives({ ...windows, protocolVersion: "1.81" })).toBe(false);
		expect(canListDrives({ ...windows, platform: "linux" })).toBe(false);
		expect(canListDrives(undefined)).toBe(false);
	});
});
