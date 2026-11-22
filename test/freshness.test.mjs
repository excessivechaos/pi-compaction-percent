import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
/** PI_PI_DIR wins; otherwise the newest installed release, so an update does not strand the tests. */
function piDir() {
	if (process.env.PI_PI_DIR) return process.env.PI_PI_DIR;
	const base = join(homedir(), ".pi", "agent", "install", "releases");
	const versions = readdirSync(base).filter((v) => /^\d+\.\d+\.\d+$/.test(v));
	versions.sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
	return join(base, versions.at(-1));
}
const PI_DIR = piDir();
const { createJiti } = await import(`${PI_DIR}/node_modules/jiti/lib/jiti.mjs`);
const j = createJiti(import.meta.url, { interopDefault: true, moduleCache: false, alias: {
  "@earendil-works/pi-coding-agent": `${PI_DIR}/node_modules/@earendil-works/pi-coding-agent/dist/index.js`,
  "@earendil-works/pi-ai": `${PI_DIR}/node_modules/@earendil-works/pi-ai/dist/index.js`,
  typebox: `${PI_DIR}/node_modules/typebox/build/index.mjs` } });
const m = await j.import(new URL("../index.ts", import.meta.url).pathname);

let checks = 0;
const eq = (a, b, l) => { assert.deepEqual(a, b, l); checks++; };

const at = (iso) => Date.parse(iso);
const assistant = (iso, model = "claude-opus-5-5", provider = "anthropic") => ({
	type: "message", timestamp: iso, id: `a-${iso}`, parentId: null,
	message: { role: "assistant", model, provider, content: [] },
});
/** A `pi-cache-keepalive` warm: `custom` entry, not an assistant message. */
const warm = (iso, over = {}) => ({
	type: "custom", customType: "cache-keepalive", timestamp: iso, id: `w-${iso}`, parentId: null,
	data: { model: "claude-opus-5-5", provider: "anthropic", promptTokens: 234_754, cacheRead: 234_752,
		cacheWrite: 0, input: 2, output: 1, result: "ok", warmsThisGap: 6, ...over },
});
const rewrite = (type, iso) => ({ type, timestamp: iso, id: `r-${iso}`, parentId: null, targetId: "x", replacement: null });

const O = { model: "claude-opus-5-5", provider: "anthropic" };

// ---- the bug this function exists for: six warms, then a compaction -----------------------------
// 10:54 assistant, warms at 11:45..16:00, answers at 16:25. The last assistant message is 5.5 h
// old, but the provider cache was read 25 minutes ago — the session is warm, not expired.
{
	const entries = [
		assistant("2026-11-22T10:54:10.790Z"),
		warm("2026-11-22T11:45:54.000Z"),
		warm("2026-11-22T12:36:53.000Z"),
		warm("2026-11-22T13:27:54.000Z"),
		warm("2026-11-22T14:18:54.000Z"),
		warm("2026-11-22T15:09:55.000Z"),
		warm("2026-11-22T16:00:57.000Z"),
	];
	eq(m.freshnessAnchor(entries, O), { at: at("2026-11-22T16:00:57.000Z"), source: "keepalive" }, "newest warm anchors");
}

// ---- the newest of the two signals wins, in either order ----------------------------------------
eq(
	m.freshnessAnchor([assistant("2026-11-22T16:10:00.000Z"), warm("2026-11-22T16:00:57.000Z")], O),
	{ at: at("2026-11-22T16:10:00.000Z"), source: "assistant" },
	"a later request beats an earlier warm",
);
eq(
	m.freshnessAnchor([assistant("2026-11-22T15:00:00.000Z"), warm("2026-11-22T16:00:57.000Z")], O),
	{ at: at("2026-11-22T16:00:57.000Z"), source: "keepalive" },
	"a later warm beats an earlier request",
);

// ---- fail-closed: a warm that did not prove warmth is not an anchor ----------------------------
{
	const base = assistant("2026-11-22T10:54:00.000Z");
	const cases = [
		[warm("2026-11-22T16:00:00.000Z", { result: "fail" }), "failed warm ignored"],
		[warm("2026-11-22T16:00:00.000Z", { result: undefined }), "warm without a result ignored"],
		[warm("2026-11-22T16:00:00.000Z", { cacheRead: 0 }), "warm that read nothing ignored"],
		[warm("2026-11-22T16:00:00.000Z", { cacheRead: undefined }), "warm without a cache read ignored"],
		[warm("2026-11-22T16:00:00.000Z", { model: "claude-sonnet-5-5" }), "warm of another model ignored"],
		[warm("2026-11-22T16:00:00.000Z", { model: undefined }), "unattributable warm ignored"],
		[warm("2026-11-22T16:00:00.000Z", { provider: "openai-codex" }), "warm on another provider ignored"],
	];
	for (const [entry, label] of cases) {
		eq(m.freshnessAnchor([base, entry], O), { at: at("2026-11-22T10:54:00.000Z"), source: "assistant" }, label);
	}
	// Unknown target model: only a warm that names no model would have matched, so nothing does.
	eq(m.freshnessAnchor([base, warm("2026-11-22T16:00:00.000Z")], {}), { at: at("2026-11-22T10:54:00.000Z"), source: "assistant" }, "no target model: warm not counted");
}

// ---- a rewrite retires the warms that precede it ----------------------------------------------
// The warm captured a payload; a compaction or /context edit replaces it, so the old warmth proves
// nothing about the next request.
for (const type of ["compaction", "context_edit", "branch_summary"]) {
	eq(
		m.freshnessAnchor(
			[assistant("2026-11-22T10:54:00.000Z"), warm("2026-11-22T11:45:00.000Z"), rewrite(type, "2026-11-22T12:00:00.000Z")],
			O,
		),
		{ at: at("2026-11-22T10:54:00.000Z"), source: "assistant" },
		`${type} retires an earlier warm`,
	);
}
// A warm after the rewrite is the live capture again.
eq(
	m.freshnessAnchor(
		[assistant("2026-11-22T10:54:00.000Z"), rewrite("compaction", "2026-11-22T12:00:00.000Z"), warm("2026-11-22T12:30:00.000Z")],
		O,
	),
	{ at: at("2026-11-22T12:30:00.000Z"), source: "keepalive" },
	"a warm after the rewrite anchors",
);
// A later request still beats a retired warm.
eq(
	m.freshnessAnchor(
		[warm("2026-11-22T11:45:00.000Z"), assistant("2026-11-22T12:05:00.000Z"), rewrite("context_edit", "2026-11-22T12:10:00.000Z")],
		O,
	),
	{ at: at("2026-11-22T12:05:00.000Z"), source: "assistant" },
	"the request after a warm wins even with a later rewrite",
);

// ---- degenerate sessions -----------------------------------------------------------------------
eq(m.freshnessAnchor([], O), { source: "none" }, "empty session");
eq(m.freshnessAnchor([rewrite("compaction", "2026-11-22T12:00:00.000Z")], O), { source: "none" }, "rewrite only");
eq(
	m.freshnessAnchor([{ type: "message", timestamp: "not-a-date", message: { role: "assistant" } }], O),
	{ source: "none" },
	"unparseable timestamp",
);
eq(
	m.freshnessAnchor([{ type: "message", message: { role: "assistant" } }], O),
	{ source: "none" },
	"entry without a timestamp",
);

console.log(`ok ${checks} checks`);
