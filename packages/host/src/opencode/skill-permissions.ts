import { type AgentConfigFile, PierProtocolError } from "@pier/protocol";
import { type JsonObject, object } from "../runtimes/resource-files.ts";

/** OpenCode accepts a single action as shorthand for a wildcard. */
function rules(value: unknown): JsonObject {
	return typeof value === "string" ? { "*": value } : object(value);
}

/** OpenCode merges permission objects in file order before evaluating their ordered rules. */
export function openCodePermissions(layers: unknown[]): JsonObject {
	const merged: JsonObject = Object.create(null);
	for (const layer of layers) {
		for (const [tool, value] of Object.entries(rules(layer))) {
			merged[tool] = typeof value === "string" ? value : { ...object(merged[tool]), ...object(value) };
		}
	}
	return merged;
}

function matches(pattern: string, value: string): boolean {
	const source = pattern
		.replace(/[.+^${}()|[\]\\]/g, "\\$&")
		.replaceAll("*", ".*")
		.replaceAll("?", ".");
	return new RegExp(`^${source}$`, process.platform === "win32" ? "i" : "").test(value);
}

export function openCodeSkillEnabled(permission: JsonObject, name: string): boolean {
	let enabled = true;
	for (const [tool, value] of Object.entries(permission)) {
		if (!matches(tool, "skill")) continue;
		for (const [pattern, action] of Object.entries(rules(value))) {
			if (matches(pattern, name)) enabled = action !== "deny";
		}
	}
	return enabled;
}

/** Change just this skill, retaining scalar defaults and ordered wildcard rules for its siblings. */
export function openCodeSkillPermission(
	files: AgentConfigFile[],
	file: AgentConfigFile,
	name: string,
	enabled: boolean,
): JsonObject {
	if (files.some((f) => f.error)) throw new PierProtocolError("CONFLICT", "请先修复 OpenCode 配置文件中的错误");
	if (/[?*]/.test(name)) throw new PierProtocolError("BAD_REQUEST", "带通配符的技能名无法单独设置权限");
	const permission = { ...rules(file.settings?.permission) };
	const lower = openCodePermissions(files.slice(0, files.indexOf(file)).map((f) => f.settings?.permission));
	const original = rules(permission.skill ?? (typeof lower.skill === "string" ? lower.skill : undefined));
	const skill = { ...original };
	permission.skill = skill;
	const effective = () => openCodePermissions(files.map((f) => (f === file ? permission : f.settings?.permission)));
	// Removing an exact deny restores an inherited ask/allow, including the default.
	if (enabled) delete skill[name];
	if (openCodeSkillEnabled(effective(), name) !== enabled)
		permission.skill = { ...original, [name]: enabled ? "allow" : "deny" };
	if (openCodeSkillEnabled(effective(), name) !== enabled)
		throw new PierProtocolError("CONFLICT", "其他 OpenCode 权限规则覆盖了此技能，请在 Agent 配置中调整规则");
	return permission;
}
