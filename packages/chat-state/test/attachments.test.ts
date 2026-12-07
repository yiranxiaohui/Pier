import { PierProtocolError } from "@pier/protocol";
import { describe, expect, it } from "vitest";
import {
	ATTACHMENTS_DIR,
	ATTACHMENTS_IGNORE_FILE,
	ATTACHMENTS_IGNORE_TEXT,
	AttachmentNames,
	attachmentName,
	isPathTaken,
	prepareAttachments,
	uploadAttachment,
	withAttachments,
} from "../src/attachments.ts";
import { splitFileRefs } from "../src/file-refs.ts";

const taken = (kind = "file") => new PierProtocolError("CONFLICT", "File exists", { kind });

describe("attachmentName", () => {
	it("keeps ordinary names, including spaces, dots and CJK", () => {
		expect(attachmentName("report.pdf")).toBe("report.pdf");
		expect(attachmentName("会议 纪要 v2.docx")).toBe("会议 纪要 v2.docx");
		expect(attachmentName(".env.example")).toBe(".env.example");
	});

	it("replaces characters file systems refuse and trims what Windows drops", () => {
		expect(attachmentName('a:b*c?"<d>|e\\f/g.txt')).toBe("a_b_c___d__e_f_g.txt");
		expect(attachmentName("tab\there\nnew.txt")).toBe("tab here new.txt");
		expect(attachmentName("  name. . ")).toBe("name");
		expect(attachmentName("-rf.txt")).toBe("_rf.txt");
	});

	it("never yields an empty, dot-only or reserved name", () => {
		expect(attachmentName("")).toBe("file");
		expect(attachmentName("..")).toBe("file");
		expect(attachmentName("...", true)).toBe("folder");
		expect(attachmentName("CON")).toBe("_CON");
		expect(attachmentName("nul.txt")).toBe("_nul.txt");
		expect(attachmentName("console.log")).toBe("console.log");
	});

	it("shortens long names but keeps the extension", () => {
		const name = attachmentName(`${"长".repeat(300)}.tar.gz`);
		expect([...name].length).toBe(120);
		expect(name.endsWith("长.gz")).toBe(true);
	});
});

describe("AttachmentNames", () => {
	it("numbers names that are taken, ignoring case", () => {
		const names = new AttachmentNames(["Report.pdf", "report-2.pdf", ".gitignore"]);
		expect(names.take("report.pdf")).toBe("report-3.pdf");
		expect(names.take("report.pdf")).toBe("report-4.pdf");
		expect(names.take("notes.md")).toBe("notes.md");
		expect(names.take("notes.md")).toBe("notes-2.md");
		expect(names.take(".gitignore")).toBe(".gitignore-2");
	});

	it("numbers folders after their whole name", () => {
		const names = new AttachmentNames(["my.project"]);
		expect(names.take("my.project", true)).toBe("my.project-2");
	});
});

describe("isPathTaken", () => {
	it("is a conflict about what is at the path", () => {
		expect(isPathTaken(taken())).toBe(true);
		expect(isPathTaken(taken("directory"))).toBe(true);
		expect(isPathTaken(new PierProtocolError("CONFLICT", "Expected offset 4", { received: 4 }))).toBe(false);
		expect(isPathTaken(new PierProtocolError("CONFLICT", "At most 8 uploads at a time"))).toBe(false);
		expect(isPathTaken(new Error("File exists"))).toBe(false);
	});
});

describe("prepareAttachments", () => {
	it("creates the folder's ignore file when it is new", async () => {
		const created: Array<[string, string]> = [];
		const names = await prepareAttachments({
			list: async () => {
				throw new PierProtocolError("NOT_FOUND", "No such directory");
			},
			create: async (path, text) => {
				created.push([path, text]);
			},
		});
		expect(created).toEqual([[ATTACHMENTS_IGNORE_FILE, ATTACHMENTS_IGNORE_TEXT]]);
		expect(ATTACHMENTS_IGNORE_FILE).toBe(`${ATTACHMENTS_DIR}/.gitignore`);
		expect(names.take(".gitignore")).toBe(".gitignore-2");
	});

	it("keeps an ignore file that is there, and the names in the folder", async () => {
		let listed = "";
		const names = await prepareAttachments({
			list: async (path) => {
				listed = path;
				return [".gitignore", "a.txt"];
			},
			create: async () => {
				throw new Error("must not write");
			},
		});
		expect(listed).toBe(ATTACHMENTS_DIR);
		expect(names.take("a.txt")).toBe("a-2.txt");
	});

	it("accepts an ignore file that appeared meanwhile, but not other failures", async () => {
		await expect(
			prepareAttachments({
				list: async () => [],
				create: async () => {
					throw taken();
				},
			}),
		).resolves.toBeInstanceOf(AttachmentNames);
		await expect(
			prepareAttachments({
				list: async () => {
					throw new PierProtocolError("FORBIDDEN", "Outside the workspace");
				},
				create: async () => {},
			}),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
	});
});

describe("uploadAttachment", () => {
	it("tries the next name when one turns out to be taken", async () => {
		const tried: string[] = [];
		const path = await uploadAttachment(new AttachmentNames(), "a.txt", false, async (path) => {
			tried.push(path);
			if (tried.length < 3) throw taken();
		});
		expect(tried).toEqual([`${ATTACHMENTS_DIR}/a.txt`, `${ATTACHMENTS_DIR}/a-2.txt`, `${ATTACHMENTS_DIR}/a-3.txt`]);
		expect(path).toBe(`${ATTACHMENTS_DIR}/a-3.txt`);
	});

	it("gives up after a few names, and at once on other errors", async () => {
		let tries = 0;
		await expect(
			uploadAttachment(new AttachmentNames(), "a.txt", false, async () => {
				tries++;
				throw taken();
			}),
		).rejects.toSatisfy(isPathTaken);
		expect(tries).toBe(5);
		tries = 0;
		await expect(
			uploadAttachment(new AttachmentNames(), "a.txt", false, async () => {
				tries++;
				throw new PierProtocolError("FORBIDDEN", "Read-only file system");
			}),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		expect(tries).toBe(1);
	});
});

describe("withAttachments", () => {
	it("refers to the uploads after the text as file references", () => {
		const text = withAttachments("总结一下", [`${ATTACHMENTS_DIR}/report.pdf`, `${ATTACHMENTS_DIR}/my notes.md`]);
		expect(text).toBe("总结一下\n\n`.pier/attachments/report.pdf` `./.pier/attachments/my notes.md`");
		expect(splitFileRefs(text).filter((part) => part.type === "file")).toEqual([
			{ type: "file", path: ".pier/attachments/report.pdf" },
			{ type: "file", path: ".pier/attachments/my notes.md" },
		]);
		expect(withAttachments("", [`${ATTACHMENTS_DIR}/logs/`])).toBe("`.pier/attachments/logs/`");
		expect(withAttachments("hi", [])).toBe("hi");
	});
});
