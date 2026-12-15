/** Opt-in layout regression: PIER_TEST_BROWSER=/path/to/chrome bun run test apps/desktop/test/composer-layout.test.ts */
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ChromiumBrowser } from "../../../packages/host/src/browser/chromium.ts";

const executable = process.env.PIER_TEST_BROWSER;
const styles = ["tokens", "base", "session", "composer", "newchat"]
	.map((name) => readFileSync(new URL(`../src/styles/${name}.css`, import.meta.url), "utf8"))
	.join("\n");

interface Rect {
	left: number;
	right: number;
	top: number;
	bottom: number;
	width: number;
	height: number;
}

interface Layout {
	composer: Rect;
	row: Rect;
	input: Rect;
	clientWidth: number;
	scrollWidth: number;
	images: Array<{ frame: Rect; image: Rect; button: Rect; fit: string; buttonVisible: boolean }>;
}

// Exercise the actual stylesheet in a rendering engine; a DOM mock cannot detect flex overflow.
describe.skipIf(!executable)("composer layout", () => {
	let browser: ChromiumBrowser | undefined;
	let profile: string | undefined;

	beforeAll(async () => {
		profile = mkdtempSync(join(tmpdir(), "pier-composer-layout-"));
		browser = await ChromiumBrowser.start(profile, "about:blank", undefined, () => {}, {
			executable,
			args: ["--headless=new", "--no-sandbox", "--window-size=1200,900"],
		});
	});

	afterAll(async () => {
		await browser?.close();
		if (profile) rmSync(profile, { recursive: true, force: true });
	});

	it("gives toolbar controls priority over hints and long model names while running", async () => {
		const icon = (size: number) => `<svg class="icon-svg" width="${size}" height="${size}"></svg>`;
		const markup = `<div class="session-view"><div class="session-bottom"><div class="composer">
			<div class="composer-input" contenteditable="true"></div><div class="composer-toolbar">
			<div class="composer-toolbar-left">
				<div class="voice-controls"><button class="ghost icon">${icon(16)}</button></div>
				<button class="ghost icon composer-attach">${icon(16)}</button>
				<div class="dropdown"><button class="chip policy-chip auto">${icon(14)}自动放行${icon(13)}</button></div>
			</div>
			<div class="composer-actions">
				<div class="composer-hints"><span class="composer-hint shortcut">Enter 引导 · Alt+Enter 排队</span></div>
				<div class="dropdown"><button class="chip agent-chip">${icon(14)}<span>Codex</span>${icon(13)}</button></div>
				<div class="dropdown"><button class="chip composer-model-chip">
					<span class="composer-model-name">GPT-6.3-Astra</span><span class="composer-model-thinking">max</span>
					<span class="composer-model-fast">${icon(12)}Fast</span>${icon(13)}
				</button></div>
				<div class="composer-send">
					<button class="subtle">排队</button><button class="subtle accent">引导</button><button class="round-button stop">${icon(14)}</button>
				</div>
			</div>
		</div></div></div></div>`;
		const result = await browser?.action({
			action: "evaluate",
			expression: `(() => {
				document.head.innerHTML = '<style>' + ${JSON.stringify(styles)} + '</style>';
				document.body.innerHTML = ${JSON.stringify(markup)};
				const area = document.querySelector('.session-bottom');
				const toolbar = document.querySelector('.composer-toolbar');
				const hints = document.querySelector('.composer-hints');
				const center = button => {
					const rect = button.getBoundingClientRect();
					return rect.y + rect.height / 2;
				};
				const rows = selector => new Set(Array.from(toolbar.querySelectorAll(selector), center)).size;
				const unfocused = getComputedStyle(hints.firstElementChild).visibility;
				const height = document.querySelector('.composer').offsetHeight;
				document.querySelector('.composer-input').focus();
				const wide = rows('button');
				const hint = hints.firstElementChild.getBoundingClientRect();
				const box = hints.getBoundingClientRect();
				const visible = getComputedStyle(hints.firstElementChild).visibility === 'visible' &&
					hint.width > 0 && hint.left >= box.left && hint.right <= box.right &&
					hint.top >= box.top && hint.bottom <= box.bottom;
				const stable = height === document.querySelector('.composer').offsetHeight;
				area.style.width = '800px';
				const compact = rows('button');
				const hidden = hints.firstElementChild.getBoundingClientRect().top >= hints.getBoundingClientRect().bottom;
				area.style.width = '884px';
				hints.append(hints.firstElementChild.cloneNode(true));
				document.querySelector('.composer-model-name').textContent = 'long-model-name-'.repeat(8);
				const long = rows('button');
				area.style.width = '520px';
				const narrow = rows('button');
				const modelAndSend = rows('.composer-model-chip, .composer-send button');
				area.style.width = '360px';
				return { unfocused, stable, wide, visible, compact, hidden, long, narrow, modelAndSend, send: rows('.composer-send button'),
					overflow: toolbar.scrollWidth > toolbar.clientWidth };
			})()`,
		});
		expect(JSON.parse(result?.text ?? "null")).toEqual({
			unfocused: "hidden",
			stable: true,
			wide: 1,
			visible: true,
			compact: 1,
			hidden: true,
			long: 1,
			narrow: 2,
			modelAndSend: 1,
			send: 1,
			overflow: false,
		});
	});

	async function render(width: number, newChat: boolean, sizes: Array<[number, number]>): Promise<Layout> {
		const attachments = sizes
			.map(([width, height]) => {
				const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}"><rect width="100%" height="100%" fill="teal"/></svg>`;
				const src = `data:image/svg+xml;base64,${Buffer.from(svg).toString("base64")}`;
				return `<div class="composer-image"><img src="${src}" alt="test image"><button type="button" title="移除" onclick="this.parentElement.remove()">×</button></div>`;
			})
			.join("");
		// Keep the same attachment/input structure shared by Composer and NewChatView.
		const markup = `<div class="session-bottom${newChat ? " new-chat-bottom" : ""}" style="width:${width}px; margin:20px"><div class="composer"><div class="composer-images">${attachments}</div><div class="composer-input" contenteditable="true">Draft text</div><div class="composer-toolbar"><button type="button">Send</button></div></div></div>`;
		const result = await browser?.action({
			action: "evaluate",
			expression: `(async () => {
				document.head.innerHTML = '<style>' + ${JSON.stringify(styles)} + '</style>';
				document.body.innerHTML = ${JSON.stringify(markup)};
				await Promise.all(Array.from(document.images, image => image.decode()));
				const rect = element => element.getBoundingClientRect().toJSON();
				const composer = document.querySelector('.composer');
				return {
					composer: rect(composer),
					row: rect(document.querySelector('.composer-images')),
					input: rect(document.querySelector('.composer-input')),
					clientWidth: composer.clientWidth,
					scrollWidth: composer.scrollWidth,
					images: Array.from(document.querySelectorAll('.composer-image'), frame => {
						const image = frame.querySelector('img');
						const button = frame.querySelector('button');
						const bounds = button.getBoundingClientRect();
						return { frame: rect(frame), image: rect(image), button: rect(button),
							fit: getComputedStyle(image).objectFit,
							buttonVisible: document.elementFromPoint(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2) === button };
					})
				};
			})()`,
		});
		return JSON.parse(result?.text ?? "null") as Layout;
	}

	function expectContained(layout: Layout) {
		expect(layout.scrollWidth).toBeLessThanOrEqual(layout.clientWidth);
		for (const { frame, image, button, fit, buttonVisible } of layout.images) {
			expect(frame.width).toBeLessThanOrEqual(160);
			expect(frame.left).toBeGreaterThanOrEqual(layout.row.left);
			expect(frame.right).toBeLessThanOrEqual(layout.row.right);
			expect(image.width).toBeLessThanOrEqual(frame.width);
			expect(image.height).toBe(64);
			expect(fit).toBe("contain");
			expect(button.left).toBeGreaterThanOrEqual(layout.composer.left);
			expect(button.right).toBeLessThanOrEqual(layout.composer.right);
			expect(button.top).toBeGreaterThanOrEqual(layout.composer.top);
			expect(button.bottom).toBeLessThanOrEqual(layout.input.top);
			expect(buttonVisible).toBe(true);
		}
		expect(layout.input.top).toBeGreaterThanOrEqual(layout.row.bottom);
	}

	for (const newChat of [false, true]) {
		describe(newChat ? "new chat" : "existing session", () => {
			it.each([900, 360, 240])("contains wide and tall images in a %ipx composer area", async (width) => {
				const layout = await render(width, newChat, [
					[12000, 100],
					[100, 12000],
					[800, 600],
				]);
				expectContained(layout);
				expect(layout.images).toHaveLength(3);
			});

			it("wraps multiple images and keeps their remove buttons clickable", async () => {
				const layout = await render(
					460,
					newChat,
					Array.from({ length: 16 }, () => [12000, 100] as [number, number]),
				);
				expectContained(layout);
				expect(layout.images).toHaveLength(16);
				expect(new Set(layout.images.map(({ frame }) => frame.top)).size).toBeGreaterThan(1);
				await browser?.action({ action: "click", selector: ".composer-image button" });
				const remaining = await browser?.action({
					action: "evaluate",
					expression: "document.querySelectorAll('.composer-image').length",
				});
				expect(remaining?.text).toBe("15");
			});
		});
	}
});
