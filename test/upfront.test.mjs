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
const ok = (value, label) => { assert.ok(value, label); checks++; };
const is = (a, b, label) => { assert.equal(a, b, label); checks++; };

// A 231k switch compaction on a 1M model: the case that produced the false "could not" at 300s.
const AT = [231_376, 150_000, 1_000_000];

// ---- the four outcomes, one line each ------------------------------------------------------
is(m.upfrontText("compacted", ...AT, 364_200), "compaction-percent: compacted before the first request at 231.4k (line 150k of 1000k) in 364.2s", "success reports the real elapsed time");
is(m.upfrontText("failed", ...AT, 63_240), "compaction-percent: could not compact before the first request at 231.4k (line 150k of 1000k) in 63.2s", "a real error still says could not");
is(m.upfrontText("abandoned", ...AT, 900_000), "compaction-percent: gave up waiting after 900.0s; the summary may still land", "abandoning the wait does not claim a failure");
is(m.upfrontText("running", ...AT, 300_000), "compaction-percent: still compacting before the first request at 231.4k (line 150k of 1000k) · 300s", "the notice says slow, not failed");

// ---- what the deadline must not say --------------------------------------------------------
ok(!m.upfrontText("running", ...AT, 300_000).includes("could not"), "the notice never claims failure");
ok(!m.upfrontText("abandoned", ...AT, 900_000).includes("could not"), "giving up never claims failure");
ok(!m.upfrontText("running", ...AT, 300_000).includes(" in "), "running is not reported as a finished duration");
ok(!m.upfrontText("abandoned", ...AT, 900_000).includes("(line"), "abandoning names no token counts to be wrong about");

// ---- the slow path keeps waiting, so it is not reported as a verdict ------------------------
is(m.upfrontText("running", ...AT, 299_600), "compaction-percent: still compacting before the first request at 231.4k (line 150k of 1000k) · 300s", "just under the deadline rounds up, as the indicator does");
is(m.upfrontText("compacted", ...AT, 0), "compaction-percent: compacted before the first request at 231.4k (line 150k of 1000k) in 0.0s", "no elapsed time still formats");
is(m.upfrontText("failed", 999, 500, 200_000, 1_000), "compaction-percent: could not compact before the first request at 999 (line 500 of 200k) in 1.0s", "below 1000 tokens stays a count");
is(new Set(["compacted", "failed", "abandoned", "running"].map((o) => m.upfrontText(o, ...AT, 300_000))).size, 4, "four outcomes, four distinct lines");

console.log(`upfront: ${checks} checks passed`);
