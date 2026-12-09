import {
	type HostDirectoryEntry,
	type HostDirectoryListing,
	type HostInfo,
	parseProtocolVersion,
} from "@pier/protocol";
import type { PierClient } from "./client.ts";

/** The picker’s “This PC” page. Only strings can be submitted as workspace paths. */
export const WINDOWS_DRIVES = Symbol("Windows drives");
export type DirectoryTarget = string | typeof WINDOWS_DRIVES;

export interface DirectoryPage {
	/** Present only when a real directory has been opened successfully. */
	directory?: HostDirectoryListing;
	parent?: DirectoryTarget;
	entries: HostDirectoryEntry[];
}

export function canListDrives(host: HostInfo | undefined): boolean {
	if (host?.platform !== "win32") return false;
	const version = parseProtocolVersion(host.protocolVersion);
	return !!version && (version.major > 1 || (version.major === 1 && version.minor >= 82));
}

/** Open the home directory by default. Only visiting “This PC” enumerates drives. */
export async function readDirectoryPage(client: PierClient, target?: DirectoryTarget): Promise<DirectoryPage> {
	if (target === WINDOWS_DRIVES) {
		const { drives } = await client.request("host.listDrives");
		return { entries: drives.map((path) => ({ name: path, path })) };
	}
	const directory = await client.request("host.listDirectories", target ? { path: target } : {});
	const parent = directory.parent ?? (canListDrives(client.host) ? WINDOWS_DRIVES : undefined);
	return { directory, parent, entries: directory.entries };
}
