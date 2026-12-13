/**
 * pi-compaction-percent
 *
 * pi triggers automatic compaction on a fixed token reserve, so one number means a different
 * fraction of every model. This extension owns the trigger instead, as percentages of the window of
 * the model that will serve the NEXT request, and does the work at the boundaries where compacting
 * is cheapest:
 *
 *   soft   (`softTokens`, 250k)   at run end, before a switch, and when the cache has expired
 *   hard   (`hardTokens`, 300k)   at turn end, mid tool loop, so a long task cannot reach the window
 *
 * They are token counts, not percentages: carrying context costs the same per token on a 500k model as
 * on a 1M one. A model that cannot hold the hard line caps at `hardWindowFraction` (90%) of its window.
 *
 * Both boundaries run after a request. Idle input hooks check before the next request as well.
 * Opening/resuming a session never starts work. Esc cancels the attempt only; it never pauses compaction.
 *
 * On a switch to another model the soft line is lowered by `marginTokens` (50k): when the context is
 * already that close to the incoming model's line it is cheaper to compact now than to pay the cold
 * start and then compact a few turns later. The same margin sets the cold band below the soft line.
 *
 * Mechanism. Compaction is written as a boundary DRAFT (`agent_before_settle` / `turn_end`
 * returning `{ entries: [{ type: "compaction", ... }] }`), never `ctx.compact()`, which aborts the
 * run and would discard the router's pending continuation. The summary is written by
 * The first entry of `compactionModels` that answers, not whichever expensive model served the turn.
 * The list is ordinary config; `"current"` stands for the model the session is already using, so a
 * list ending in `"current"` always has a working summariser, and an empty list means "pi native".
 * Pi-initiated compactions (`/compact`, overflow recovery) use the same summariser through
 * `session_before_compact`; if that model is unavailable pi summarises as it always did.
 *
 * The next model comes from the `router:next` entry published by pi-subscription-router. Without
 * it the window of the current model applies and the rules are identical, minus the switch rule.
 *
 * Run pi with `compaction.enabled: false` so pi's token trigger stays out of the way. Overflow
 * recovery is unaffected: pi consults that flag only in shouldCompact().
 *
 * Config: `$PI_CODING_AGENT_DIR/compaction-percent.json`. Commands: /compact-pct, /compaction-percent.
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { ExtensionAPI, ExtensionContext, ProjectedSessionEntry, SessionEntry } from "@earendil-works/pi-coding-agent";
import { compact, estimateTokens, generateSummaryWithUsage } from "@earendil-works/pi-coding-agent";

const AGENT_DIR = process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent");
export const CONFIG_PATH = join(AGENT_DIR, "compaction-percent.json");

/** Session entry published by pi-subscription-router: the model the next request will use. */
export const NEXT_ENTRY = "router:next";
/** Live accessor the router registers on globalThis: `(ctx) => "provider/id" | undefined`. */
export const PEEK_NEXT = Symbol.for("pi-subscription-router:peek-next");

/** Ask the router for the next model right now; no dependency on handler order. */
function peekNext(ctx: ExtensionContext): string | undefined {
	const peek = (globalThis as Record<symbol, unknown>)[PEEK_NEXT];
	if (typeof peek !== "function") return undefined;
	try {
		const key = (peek as (c: ExtensionContext) => unknown)(ctx);
		return typeof key === "string" ? key : undefined;
	} catch {
		return undefined;
	}
}

export interface CompactionPercentConfig {
	enabled: boolean;
	/** Soft line in tokens: compact at run end, before a switch, or when the cache has expired. */
	softTokens: number;
	/** Hard line in tokens: compact between turns of a tool loop. */
	hardTokens: number;
	/** A model that cannot hold `hardTokens` uses this fraction of its window instead (0.9). */
	hardWindowFraction: number;
	/** Distance from the hard line down to the soft line; capped at a quarter of the hard line. */
	softGapTokens: number;
	/**
	 * The line for a bust we already know about: the next request rewrites the whole
	 * prefix (the cache expired, or the system prompt changed under it). Above this,
	 * compact first: one summary plus a small write beats one giant one.
	 */
	bustTokens: number;
	/** How far below the soft line still counts as "at the line" on a switch or a cold cache. */
	marginTokens: number;
	/**
	 * Summarisers, tried in order. Each entry is a `provider/id` (a router virtual model is fine) or
	 * `"current"` for the model this session is already using. Empty: pi summarises itself.
	 */
	compactionModels: string[];
	/**
	 * Thinking level for the summariser itself (`off`, `minimal`, `low`, `medium`, `high`, `xhigh`,
	 * `max`). Measured on a 94.5k prefix with deepseek-v4.1-flash: `max` spent 1,506 reasoning
	 * tokens, took 65s instead of 42s, cost $0.002 more, and kept a fifth more of the concrete
	 * numbers. The value must be an effort the summariser model supports; model-specific values override it.
	 */
	compactionThinking: string;
	/** Per-model thinking overrides, keyed by `provider/modelId`. */
	compactionThinkingByModel: Record<string, string>;
	/** Decide and log, never compact. */
	dryRun: boolean;
}

export const DEFAULT_CONFIG: CompactionPercentConfig = {
	enabled: true,
	softTokens: 250_000,
	hardTokens: 300_000,
	hardWindowFraction: 0.9,
	softGapTokens: 50_000,
	bustTokens: 150_000,
	marginTokens: 50_000,
	compactionModels: ["current"],
	compactionThinking: "off",
	compactionThinkingByModel: {},
	dryRun: false,
};

/** A token count: a positive integer, or the fallback. */
export function readTokens(value: unknown, fallback: number): number {
	const n = typeof value === "string" && value.trim() !== "" ? Number(value) : value;
	return typeof n === "number" && Number.isFinite(n) && n > 0 ? Math.round(n) : fallback;
}

/** `250k`, `1.2m` or `250000` -> tokens; undefined when it is not a count. */
export function readTokenArg(value: unknown): number | undefined {
	if (typeof value === "number") return Number.isFinite(value) && value > 0 ? Math.round(value) : undefined;
	if (typeof value !== "string") return undefined;
	const match = /^([0-9]+(?:\.[0-9]+)?)\s*([km])?$/i.exec(value.trim());
	if (!match) return undefined;
	const n = Number(match[1]) * (match[2]?.toLowerCase() === "k" ? 1_000 : match[2]?.toLowerCase() === "m" ? 1_000_000 : 1);
	return Number.isFinite(n) && n > 0 ? Math.round(n) : undefined;
}

/** A fraction of the window in (0, 1]. */
export function readFraction(value: unknown, fallback: number): number {
	const n = typeof value === "string" && value.trim() !== "" ? Number(value) : value;
	return typeof n === "number" && Number.isFinite(n) && n > 0 && n <= 1 ? n : fallback;
}

/** Accept `compactionModels: [...]`, and the single `compactionModel` of 2.0 as a one-item list. */
export function readModels(raw: Record<string, unknown>): string[] {
	const list = Array.isArray(raw.compactionModels)
		? raw.compactionModels
		: typeof raw.compactionModel === "string"
			? [raw.compactionModel]
			: undefined;
	if (list === undefined) return [...DEFAULT_CONFIG.compactionModels];
	const seen = new Set<string>();
	return list
		.filter((entry): entry is string => typeof entry === "string")
		.map((entry) => entry.trim())
		.filter((entry) => entry !== "" && !seen.has(entry) && seen.add(entry) !== undefined);
}

/**
 * The ordered keys to try, with `"current"` expanded to the model that would serve the next request.
 * `current` is dropped when it is already listed, and a list that is only `["current"]` with no known
 * current model yields nothing — the caller then leaves the compaction to pi.
 */
export function summariserKeys(models: readonly string[], currentKey: string | undefined): string[] {
	const out: string[] = [];
	for (const entry of models) {
		const key = entry === "current" ? currentKey : entry;
		if (!key || out.includes(key)) continue;
		out.push(key);
	}
	return out;
}

/** The thinking levels pi understands; anything else falls back to `off`. */
export const THINKING_LEVELS: readonly string[] = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];

/** A thinking level, or `off` when the value is not one pi knows. */
export function readThinking(value: unknown): string {
	return typeof value === "string" && THINKING_LEVELS.includes(value.trim()) ? value.trim() : DEFAULT_CONFIG.compactionThinking;
}

/** Accept only known thinking levels in a `provider/modelId` override map. */
export function readThinkingByModel(value: unknown): Record<string, string> {
	if (value === null || typeof value !== "object" || Array.isArray(value)) return {};
	return Object.fromEntries(Object.entries(value).flatMap(([key, level]) => {
		const model = key.trim();
		const thinking = typeof level === "string" ? level.trim() : "";
		return model && THINKING_LEVELS.includes(thinking) ? [[model, thinking]] : [];
	}));
}

/** Resolve the effort for one summariser, falling back to the global setting. */
export function summariserThinking(config: Pick<CompactionPercentConfig, "compactionThinking" | "compactionThinkingByModel">, modelKey: string): string {
	return config.compactionThinkingByModel[modelKey] ?? config.compactionThinking;
}

/** Keep the hard line at or above the soft line, whatever the file says. */
export function normalize(config: CompactionPercentConfig): CompactionPercentConfig {
	const hard = Math.max(1_000, readTokens(config.hardTokens, DEFAULT_CONFIG.hardTokens));
	const soft = Math.min(readTokens(config.softTokens, DEFAULT_CONFIG.softTokens), hard - 1_000);
	return {
		...config,
		hardTokens: hard,
		softTokens: Math.max(1_000, soft),
		hardWindowFraction: readFraction(config.hardWindowFraction, DEFAULT_CONFIG.hardWindowFraction),
		softGapTokens: readTokens(config.softGapTokens, DEFAULT_CONFIG.softGapTokens),
		bustTokens: readTokens(config.bustTokens, DEFAULT_CONFIG.bustTokens),
		marginTokens: readTokens(config.marginTokens, DEFAULT_CONFIG.marginTokens),
	};
}

export function loadConfig(path = CONFIG_PATH): CompactionPercentConfig {
	if (!existsSync(path)) return { ...DEFAULT_CONFIG };
	try {
		const raw = JSON.parse(readFileSync(path, "utf-8")) as Record<string, unknown>;
		return normalize({
			enabled: typeof raw.enabled === "boolean" ? raw.enabled : DEFAULT_CONFIG.enabled,
			softTokens: readTokens(raw.softTokens, DEFAULT_CONFIG.softTokens),
			hardTokens: readTokens(raw.hardTokens, DEFAULT_CONFIG.hardTokens),
			hardWindowFraction: readFraction(raw.hardWindowFraction, DEFAULT_CONFIG.hardWindowFraction),
			softGapTokens: readTokens(raw.softGapTokens, DEFAULT_CONFIG.softGapTokens),
			bustTokens: readTokens(raw.bustTokens, DEFAULT_CONFIG.bustTokens),
			marginTokens: readTokens(raw.marginTokens, DEFAULT_CONFIG.marginTokens),
			compactionModels: readModels(raw),
			compactionThinking: readThinking(raw.compactionThinking),
			compactionThinkingByModel: readThinkingByModel(raw.compactionThinkingByModel),
			dryRun: typeof raw.dryRun === "boolean" ? raw.dryRun : DEFAULT_CONFIG.dryRun,
		});
	} catch {
		return { ...DEFAULT_CONFIG };
	}
}

export function saveConfig(config: CompactionPercentConfig, path = CONFIG_PATH): void {
	mkdirSync(dirname(path), { recursive: true });
	const tmp = `${path}.tmp-${process.pid}`;
	writeFileSync(tmp, `${JSON.stringify(config, null, 2)}\n`);
	renameSync(tmp, path);
}

/** Parse `provider/modelId`, splitting at the first slash: ids may contain more. */
export function splitModelKey(key: string): { provider: string; id: string } | undefined {
	const i = key.indexOf("/");
	return i <= 0 || i === key.length - 1 ? undefined : { provider: key.slice(0, i), id: key.slice(i + 1) };
}

// ---------------------------------------------------------------------------------------------
// Decision
// ---------------------------------------------------------------------------------------------

export type Boundary = "settle" | "turn";

export interface Lines {
	soft: number;
	hard: number;
}

/**
 * Absolute token lines. Carrying context costs the same per token on a 500k model as on a 1M one, so
 * the lines are counts, not percentages: `hardTokens` with `softTokens` below it. A model that cannot
 * hold the hard line gets `hardWindowFraction` of its window instead, and the soft line keeps its gap.
 * A switch lowers the soft line by `marginTokens`.
 */
export function lines(config: CompactionPercentConfig, window: number, switching: boolean): Lines {
	const hard = Math.max(0, Math.min(config.hardTokens, Math.floor(window * config.hardWindowFraction)));
	const gap = Math.min(config.softGapTokens, Math.floor(hard / 4));
	const soft = Math.max(0, Math.min(config.softTokens, hard - gap));
	return { soft: Math.max(0, soft - (switching ? config.marginTokens : 0)), hard };
}

export type Decision =
	| {
			compact: true;
			tier: "soft" | "hard" | "bust";
			tokens: number;
			line: number;
			window: number;
			/** Set on a bust decision: why the next request will write the whole prefix. */
			bust?: BustReason;
	  }
	| { compact: false; reason: string };

/** Why the cached prefix is going to be rewritten no matter what. */
export type BustReason = "expired" | "drift" | "switch";

/**
 * Pure rule.
 *   settle: the run is ending, nothing is in flight -> soft line (lowered on a switch).
 *   turn:   a tool loop continues -> a pending switch uses the lowered soft line, otherwise the
 *           hard line. A turn with no tool results defers to settle.
 *
 * A cold cache is its own trigger: whatever happens next is a full write of the whole prefix, so
 * compacting first — one summary plus a small write — is cheaper as soon as the context is near the
 * soft line. `cacheCold` is measured against the provider's TTL, and the band is `marginPercent`
 * below the soft line.
 */
export function decide(input: {
	config: CompactionPercentConfig;
	boundary: Boundary;
	tokens: number | undefined;
	window: number | undefined;
	switching: boolean;
	/** `turn` only: the turn issued tool calls, so another request follows. */
	loopContinues?: boolean;
	/**
	 * The prefix is going to be rewritten whatever happens next: the cache expired
	 * (`expired`), or the system prompt changed underneath it (`drift`).
	 */
	bust?: BustReason;
	now: number;
	backoffUntil?: number;
	skipBelow?: number;
}): Decision {
	const { config, boundary, tokens, window, switching, loopContinues, bust, now, backoffUntil, skipBelow } = input;
	if (!config.enabled) return { compact: false, reason: "disabled" };
	if (tokens === undefined) return { compact: false, reason: "no-usage" };
	if (window === undefined || window <= 0) return { compact: false, reason: "no-window" };
	if (backoffUntil !== undefined && now < backoffUntil) return { compact: false, reason: "backoff" };
	if (skipBelow !== undefined && tokens < skipBelow) return { compact: false, reason: "nothing-to-compact" };
	const l = lines(config, window, switching);
	// A known bust: pay a summary now instead of writing the whole context on the next request.
	// Only when a request is actually next — a settle, or a turn that still has a tool loop to run.
	// The line is its own setting: a bust is expensive in proportion to the context, not to the
	// window, so it sits below the soft line and does not move with it.
	if (bust !== undefined && (boundary === "settle" || loopContinues === true)) {
		const bustLine = Math.min(config.bustTokens, l.hard);
		if (tokens >= bustLine) return { compact: true, tier: "bust", tokens, line: bustLine, window, bust };
	}
	if (boundary === "settle") {
		return tokens >= l.soft ? { compact: true, tier: "soft", tokens, line: l.soft, window } : { compact: false, reason: "below" };
	}
	if (!loopContinues) return { compact: false, reason: "deferred-to-settle" };
	if (switching && tokens >= l.soft) return { compact: true, tier: "soft", tokens, line: l.soft, window };
	if (tokens >= l.hard) return { compact: true, tier: "hard", tokens, line: l.hard, window };
	return { compact: false, reason: "below" };
}

/**
 * After a compaction, judge whether it helped. When the context is still above 80% of what it was,
 * the kept tail (or the next tool results) refilled it, so compacting again right away would only
 * pay another summary: hold until it has grown by a tenth of the window.
 */
export function floorAfter(before: number, after: number, window: number): number | undefined {
	return after > before * 0.8 ? Math.ceil(after + window * 0.1) : undefined;
}

// ---------------------------------------------------------------------------------------------
// Session reading
// ---------------------------------------------------------------------------------------------

interface Next {
	model: string;
	source: string;
}

/** Session entry type recording the system prompt the model has actually been sent. */
export const PROMPT_ENTRY = "compaction-percent:prompt";

/** A stable digest of the rendered system prompt; FNV-1a, enough to detect a change. */
export function promptFingerprint(text: string): string {
	let hash = 0x811c9dc5;
	for (let i = 0; i < text.length; i++) {
		hash ^= text.charCodeAt(i);
		hash = Math.imul(hash, 0x01000193) >>> 0;
	}
	return `${text.length}:${hash.toString(16).padStart(8, "0")}`;
}

/** Text of a payload prompt field: a plain string, or a list of blocks. */
function promptBlocks(value: unknown): string | undefined {
	if (typeof value === "string") return value;
	if (!Array.isArray(value)) return undefined;
	const parts: string[] = [];
	for (const block of value) {
		if (typeof block === "string") {
			parts.push(block);
			continue;
		}
		const text = (block as { text?: unknown } | undefined)?.text;
		if (typeof text === "string") parts.push(text);
	}
	return parts.length > 0 ? parts.join("\n") : undefined;
}

/**
 * The system prompt as the provider receives it, read from the request payload (`system` for
 * messages-style APIs, `instructions` for responses-style ones) instead of from
 * `ctx.getSystemPrompt()`. The two are meant to agree, but a reload or a prompt-loadout refresh
 * re-renders the local one, and only the payload is what the provider's cache entry was built on.
 */
export function wireSystemPrompt(payload: unknown): string | undefined {
	if (typeof payload === "string") return payload;
	if (payload === null || typeof payload !== "object") return undefined;
	const bag = payload as Record<string, unknown>;
	for (const key of ["system", "instructions"]) {
		const text = promptBlocks(bag[key]);
		if (text !== undefined) return text;
	}
	// `messages` for chat-style APIs, `input` for responses-style ones (`openai-codex`,
	// `openai-responses`): both carry the prompt as a leading system item. `developer` is the
	// same prompt under the role OpenAI reasoning models use, and a `developer` item may also
	// be a tool-addition marker with no text — hence the scan, not a fixed index.
	for (const list of [bag.messages, bag.input]) {
		if (!Array.isArray(list)) continue;
		for (const item of list) {
			const role = (item as { role?: unknown } | undefined)?.role;
			if (role !== "system" && role !== "developer") continue;
			const text = promptBlocks((item as { content?: unknown }).content);
			if (text !== undefined) return text;
		}
	}
	return undefined;
}

/** Index of the first character that differs, or -1. Enough to see what a drift actually was. */
export function firstDifference(a: string, b: string): number {
	const end = Math.min(a.length, b.length);
	for (let i = 0; i < end; i++) if (a[i] !== b[i]) return i;
	return a.length === b.length ? -1 : end;
}

export interface PromptRecord {
	/** The local `ctx.getSystemPrompt()` view. Also what older records carry alone. */
	fingerprint?: string;
	/** The same string, kept separate so a record carries both views. */
	local?: string;
	/** The prompt taken from the request payload: what the provider's cache entry was built on. */
	wire?: string;
	/** How the two views related on that request: `none` means they were never compared. */
	sees?: PromptView;
	/** The *selected* model the prompt was sent under; the router's own choices are not recorded. */
	model?: string;
}

/**
 * The newest prompt record in this session. `{}` when the session predates the record:
 * an unknown baseline is neither a drift nor a switch.
 */
export function lastSentPromptRecord(entries: readonly { type?: string; customType?: string; data?: unknown }[]): PromptRecord {
	for (let i = entries.length - 1; i >= 0; i--) {
		const entry = entries[i];
		if (entry?.type !== "custom" || entry.customType !== PROMPT_ENTRY) continue;
		const data = entry.data as PromptRecord | undefined;
		const record: PromptRecord = {};
		if (typeof data?.fingerprint === "string") record.fingerprint = data.fingerprint;
		if (typeof data?.local === "string") record.local = data.local;
		if (typeof data?.wire === "string") record.wire = data.wire;
		if (data?.sees === "exact" || data?.sees === "contains" || data?.sees === "differs") record.sees = data.sees;
		if (typeof data?.model === "string") record.model = data.model;
		return record;
	}
	return {};
}

/** The fingerprint of the prompt the model was last sent. */
export function lastSentPrompt(entries: readonly { type?: string; customType?: string; data?: unknown }[]): string | undefined {
	return lastSentPromptRecord(entries).fingerprint;
}

/** How the local render and the payload's prompt related on one request. */
export type PromptView =
	/** Never compared (a record from before the wire fingerprint existed). */
	| "none"
	/** The payload's prompt is the local render, byte for byte. */
	| "exact"
	/** The payload carries the local render inside a wrapper (Claude Code's preamble, say). */
	| "contains"
	/** One has text the other does not: the local render is not a view of what was sent. */
	| "differs";

/** Classify one request's two views of the system prompt. */
export function promptView(localText: string, wireText: string | undefined): PromptView {
	if (wireText === undefined) return "none";
	if (wireText === localText) return "exact";
	return wireText.includes(localText) ? "contains" : "differs";
}

/** What a changed local prompt means. */
export type DriftVerdict =
	/** Same as the last request, or no baseline to judge against. */
	| "none"
	/** The local prompt changed; the record comes from a session where the two views agreed. */
	| "drift"
	/** The local prompt changed, but local and wire already disagreed last time, so the change may
	 * not be in what the provider caches. Held back rather than spending a summary on it. */
	| "unconfirmed";

/**
 * Judge a local prompt against the last request's record. Drift is only claimed from a record
 * whose views lined up (`sees` of `exact` or `contains`): then a change in the local render is a
 * change in the head the cache was built on. A record that already disagreed — a reload or a
 * loadout change re-rendering the prompt, or one written before the wire view existed — cannot
 * tell an edit from its own noise, so it logs instead of spending a summary.
 */
export function driftVerdict(baseline: PromptRecord, localNow: string | undefined): DriftVerdict {
	const local = baseline.local ?? baseline.fingerprint;
	if (local === undefined || localNow === undefined) return "none";
	if (local === localNow) return "none";
	// Only a record that saw the local render inside what went on the wire can turn a
	// change here into a claim about the cached head.
	const sees = baseline.sees ?? "none";
	return sees === "exact" || sees === "contains" ? "drift" : "unconfirmed";
}

/** `model_select` sources that mean the user chose this model. The router never emits one. */
export const USER_MODEL_SOURCES: readonly string[] = ["set", "cycle"];

/** True when the user picked this model, as opposed to the router or a restore. */
export function isUserModelSwitch(source: unknown): boolean {
	return typeof source === "string" && USER_MODEL_SOURCES.includes(source);
}

/**
 * True when the selected model differs from the one the last request was sent under: a
 * switch the user made, possibly followed by a reload before any request went out.
 * A virtual `router/*` model is the selected model both times, so its internal routing
 * never shows up here.
 */
export function switchedSinceLastRequest(record: PromptRecord, currentKey: string | undefined): boolean {
	return record.model !== undefined && currentKey !== undefined && record.model !== currentKey;
}

/** `provider/id` of the newest assistant response, and the index it sits at. */
export function lastResponse(entries: readonly SessionEntry[]): { key: string; index: number } | undefined {
	for (let i = entries.length - 1; i >= 0; i--) {
		const entry = entries[i] as unknown as { type?: string; message?: { role?: string; provider?: string; model?: string } };
		const m = entry.message;
		if (entry.type === "message" && m?.role === "assistant" && typeof m.provider === "string" && typeof m.model === "string") {
			return { key: `${m.provider}/${m.model}`, index: i };
		}
	}
	return undefined;
}

/** Which entry proved the provider's cache entry for this session was still alive. */
export type CacheAnchorSource = "assistant" | "keepalive" | "none";

export interface CacheAnchor {
	/** When the provider's cache entry was last refreshed, in ms since epoch. */
	at?: number;
	source: CacheAnchorSource;
}

/** Entry types that rewrite the payload a keepalive had captured. */
const REWRITE_ENTRIES = new Set(["compaction", "context_edit", "branch_summary"]);

/**
 * A keepalive only proves warmth when it reports success, actually read the provider cache, and
 * warmed the prefix of the model the next request will use. A warm of another model's payload, or
 * one whose read missed, says nothing about this request.
 */
function keepaliveWarmed(
	data: Record<string, unknown> | undefined,
	model: string | undefined,
	provider: string | undefined,
): boolean {
	if (data === undefined) return false;
	if (data.result !== "ok") return false;
	if (typeof data.cacheRead !== "number" || data.cacheRead <= 0) return false;
	// Fail closed: a warm we cannot attribute to the model that will serve the next request proves
	// nothing about it, so it must not suppress a compaction the expiry rule would have made.
	if (model === undefined || data.model !== model) return false;
	if (provider !== undefined && data.provider !== undefined && data.provider !== provider) return false;
	return true;
}

/**
 * When this session's provider cache entry was last refreshed.
 *
 * A completed request always counts: an assistant message means the provider answered, and the
 * cache read on the way refreshes the entry's TTL. `pi-cache-keepalive` warms the same prefix while
 * a session sits idle, and its warms are not assistant messages — they are `custom` entries
 * carrying the response usage. Counting them is the difference between "the entry expired during a
 * five-hour question, so the next request is a cold start" (compact first) and "it was refreshed 25
 * minutes ago" (send the request). Only warms that succeeded, read the cache, and covered this model
 * count; a rewrite boundary (`compaction`, `context_edit`, `branch_summary`) retires every warm that
 * precedes it, because those entries change the payload the warm had captured.
 *
 * Entries are read in file order, which is the order they were appended in and therefore the order
 * they happened in. The scan stops at the newest completed request: everything before it is older,
 * so it cannot beat the request on the `>=` tie-break.
 */
export function freshnessAnchor(
	entries: readonly SessionEntry[],
	options: { model?: string; provider?: string } = {},
): CacheAnchor {
	let assistantAt: number | undefined;
	let keepaliveAt: number | undefined;
	let rewrittenAt: number | undefined;
	for (let i = entries.length - 1; i >= 0; i--) {
		const entry = entries[i] as unknown as {
			type?: string;
			timestamp?: string;
			message?: { role?: string };
			customType?: string;
			data?: Record<string, unknown>;
		};
		if (typeof entry.timestamp !== "string") continue;
		const at = Date.parse(entry.timestamp);
		if (!Number.isFinite(at)) continue;
		if (entry.type === "message" && entry.message?.role === "assistant") {
			// The newest completed request wins ties, and nothing older can beat it: scanning
			// backwards already passed every keepalive that could be newer. This also keeps the
			// common case (no keepalives at all) a read of the last few entries, not the whole file.
			assistantAt = at;
			break;
		}
		if (entry.type === "custom" && entry.customType === "cache-keepalive") {
			if (keepaliveAt === undefined && rewrittenAt === undefined && keepaliveWarmed(entry.data, options.model, options.provider)) {
				keepaliveAt = at;
			}
			continue;
		}
		if (entry.type !== undefined && REWRITE_ENTRIES.has(entry.type)) rewrittenAt ??= at;
	}
	if (assistantAt !== undefined && (keepaliveAt === undefined || assistantAt >= keepaliveAt)) {
		return { at: assistantAt, source: "assistant" };
	}
	if (keepaliveAt !== undefined) return { at: keepaliveAt, source: "keepalive" };
	return { source: "none" };
}

/** The router's published next model, if it was published after the latest response. */
export function nextModel(entries: readonly SessionEntry[]): Next | undefined {
	const last = lastResponse(entries);
	for (let i = entries.length - 1; i >= 0; i--) {
		if (last && i < last.index) return undefined; // older than the latest response: stale
		const entry = entries[i] as unknown as { type?: string; customType?: string; data?: { model?: unknown; source?: unknown } };
		if (entry.type === "custom" && entry.customType === NEXT_ENTRY && typeof entry.data?.model === "string") {
			return { model: entry.data.model, source: typeof entry.data.source === "string" ? entry.data.source : "?" };
		}
	}
	return undefined;
}

// ---------------------------------------------------------------------------------------------
// Cut and summary
// ---------------------------------------------------------------------------------------------

type AgentMessage = ProjectedSessionEntry["messages"][number];

const CUT_ROLES = new Set(["user", "assistant", "bashExecution", "custom", "branchSummary", "compactionSummary"]);

export interface Cut {
	/** Index into the projection of the first entry kept. */
	index: number;
	firstKeptEntryId: string;
	/** Messages that the summary replaces. */
	messages: AgentMessage[];
	previousSummary?: string;
}

/**
 * Choose what to summarise, on the PROJECTION (what the model actually sees), the way pi's own
 * preparation does: after context edits, after the previous compaction, never between a tool call
 * and its result, keeping roughly `keepRecentTokens` of the newest messages.
 */
export function chooseCut(entries: readonly ProjectedSessionEntry[], keepRecentTokens: number): Cut | undefined {
	let start = 0;
	let previousSummary: string | undefined;
	const prev = entries.findIndex((e) => e.sourceEntry.type === "compaction" && e.messages.length > 0);
	if (prev >= 0) {
		previousSummary = (entries[prev].sourceEntry as unknown as { summary?: string }).summary;
		start = prev + 1;
	}
	const end = entries.length;
	const points: number[] = [];
	for (let i = start; i < end; i++) {
		const e = entries[i];
		if (e.sourceEntry.type !== "compaction" && e.messages.some((m) => CUT_ROLES.has(m.role))) points.push(i);
	}
	if (points.length === 0) return undefined;
	let acc = 0;
	let cut: number | undefined;
	for (let i = end - 1; i >= start; i--) {
		const tokens = entries[i].messages.reduce((sum, m) => sum + estimateTokens(m), 0);
		if (tokens === 0) continue;
		acc += tokens;
		if (acc >= keepRecentTokens) {
			cut = points.find((p) => p >= i) ?? points[points.length - 1];
			break;
		}
	}
	if (cut === undefined) return undefined; // everything fits in the kept window: nothing to summarise
	while (cut > start) {
		const before = entries[cut - 1];
		if (before.sourceEntry.type === "compaction" || before.messages.length > 0) break;
		cut--;
	}
	const messages = entries
		.slice(start, cut)
		.flatMap((e) => (e.sourceEntry.type === "compaction" ? [] : e.messages.filter((m) => m.role !== "system")));
	const id = entries[cut]?.sourceEntry.id;
	if (messages.length === 0 || !id) return undefined;
	return { index: cut, firstKeptEntryId: id, messages, ...(previousSummary ? { previousSummary } : {}) };
}

// ---------------------------------------------------------------------------------------------
// Extension
// ---------------------------------------------------------------------------------------------

/** Set PI_COMPACTION_PERCENT_LOG=/path to record every boundary decision. */
const LOG_PATH = process.env.PI_COMPACTION_PERCENT_LOG;
const log = (message: string) => {
	if (!LOG_PATH) return;
	try {
		appendFileSync(LOG_PATH, `${new Date().toISOString()} ${message}\n`);
	} catch {}
};

/**
 * When to say an upfront compaction is taking longer than it should. 300s covers a `max` thinking
 * summary of a 100k prefix (~65s measured) with room to spare; a switch compaction of 231k tokens
 * with `max` once took 364s, which is the case this notice exists for.
 */
const COMPACT_UPFRONT_NOTICE_MS = 300_000;
/**
 * Maximum duration of an upfront attempt before cancellation; never leave a late summary running.
 */
const COMPACT_UPFRONT_ABANDON_MS = 900_000;
/**
 * After a summary that genuinely failed (not one the user canceled), hold off this long so the
 * next boundary does not immediately pay for the same failure. In memory only: never persisted.
 */
const FAILURE_BACKOFF_MS = 60_000;
const fmt = (n: number) => (n >= 1000 ? `${Math.round(n / 100) / 10}k` : String(n));

/** `⧗ compacting threshold · 240k · 12s` — the one line that says why a quiet session is not hung. */
export function indicatorText(label: string, tokens: number | undefined, elapsedMs: number): string {
	const seconds = Math.max(0, Math.round(elapsedMs / 1000));
	return `⧗ compacting ${label}${tokens === undefined ? "" : ` · ${fmt(tokens)}`} · ${seconds}s`;
}

/** How an upfront compaction ended, as far as the first request is concerned. */
export type UpfrontOutcome = "compacted" | "failed" | "abandoned" | "running";

/**
 * What to say about an upfront compaction. Passing the notice deadline is `running`, never a
 * failure: pi keeps the first request on the compaction either way, so returning early frees nothing
 * and "could not compact" would report a failure that did not happen — measured on a 231k switch
 * compaction that summed in 364s, after the old ceiling had already announced failure, and whose
 * request still went out compacted.
 */
export function upfrontText(outcome: UpfrontOutcome, tokens: number, line: number, window: number, elapsedMs: number): string {
	const at = `at ${fmt(tokens)} (line ${fmt(line)} of ${fmt(window)})`;
	const seconds = (Math.max(0, elapsedMs) / 1000).toFixed(1);
	switch (outcome) {
		case "compacted":
			return `compaction-percent: compacted before the first request ${at} in ${seconds}s`;
		case "failed":
			return `compaction-percent: could not compact before the first request ${at} in ${seconds}s`;
		case "abandoned":
			return `compaction-percent: gave up waiting after ${seconds}s; the summary may still land`;
		case "running":
			return `compaction-percent: still compacting before the first request ${at} · ${Math.round(Math.max(0, elapsedMs) / 1000)}s`;
	}
}

export default function compactionPercent(pi: ExtensionAPI): void {
	let config = loadConfig();
	// Esc stops the attempt in hand; it never pauses automatic compaction. The next boundary that
	// qualifies compacts again. (Sessions may still carry `compaction-percent:paused` entries from
	// older versions; they are ignored.)
	let closed = false;
	let cancelActive: (() => void) | undefined;
	let summarySignal: AbortSignal | undefined;
	/** A real failure, not a cancel: back off briefly so the next boundary does not repeat it at once. */
	const backOff = (): void => { backoffUntil = Date.now() + FAILURE_BACKOFF_MS; };
	const beginAttempt = (ctx: ExtensionContext) => {
		const controller = new AbortController();
		const parent = ctx.signal;
		let unsubscribe: (() => void) | undefined;
		const cancel = () => {
			if (controller.signal.aborted) return;
			controller.abort(new Error("Compaction canceled"));
		};
		parent?.addEventListener("abort", cancel, { once: true });
		if (parent?.aborted) cancel();
		if (ctx.hasUI) unsubscribe = ctx.ui.onTerminalInput((data) => {
			if (data === "\u001b" || data === "\u001b[27u") {
				cancel();
				ctx.abort();
				return { consume: true };
			}
		});
		cancelActive = cancel;
		summarySignal = controller.signal;
		return {
			signal: controller.signal,
			finish: () => {
				parent?.removeEventListener("abort", cancel);
				unsubscribe?.();
				if (cancelActive === cancel) { cancelActive = undefined; summarySignal = undefined; }
			},
		};
	};
	// Observe late provider failures, but release the handler promptly on cancellation.
	const abortable = <T>(work: Promise<T>, signal: AbortSignal): Promise<T> => new Promise((resolve, reject) => {
		const abort = () => reject(signal.reason ?? new Error("Compaction canceled"));
		if (signal.aborted) { work.catch(() => {}); abort(); return; }
		signal.addEventListener("abort", abort, { once: true });
		work.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
	});
	/**
	 * Boundary drafts use the normal working area. Upfront/native compaction owns its native UI.
	 */
	let indicatorTimer: ReturnType<typeof setInterval> | undefined;
	let indicatorLabel = "";
	let indicatorSince = 0;
	let indicatorTokens: number | undefined;
	const paintIndicator = (ctx: ExtensionContext): void => {
		try {
			ctx.ui.setWorkingMessage(`${indicatorText(indicatorLabel, indicatorTokens, Date.now() - indicatorSince)} (esc to cancel)`);
			ctx.ui.setWorkingVisible(true);
		} catch {
			// Display updates must never break compaction.
		}
	};
	const startIndicator = (ctx: ExtensionContext, label: string, tokens: number | undefined): void => {
		stopIndicator(ctx);
		indicatorLabel = label;
		indicatorTokens = tokens;
		indicatorSince = Date.now();
		paintIndicator(ctx);
		indicatorTimer = setInterval(() => paintIndicator(ctx), 1000);
		indicatorTimer.unref?.();
	};
	const stopIndicator = (ctx: ExtensionContext): void => {
		if (indicatorTimer !== undefined) {
			clearInterval(indicatorTimer);
			indicatorTimer = undefined;
			try { ctx.ui.setWorkingVisible(false); } catch {}
		}
		try {
			ctx.ui.setWorkingMessage();
		} catch {
			// Same: decoration.
		}
	};
	/** Fingerprint of the system prompt the model was last sent, for the drift check. */
	let sentPrompt: string | undefined;
	/** The last request's prompt record, both views: the baseline `driftVerdict` judges against. */
	let baseline: PromptRecord = {};
	/** One log line per session explaining a local/wire disagreement. */
	let warnedDriftSource = false;
	/** A model the user picked that has not yet seen a request; consumed by the next decision. */
	let pendingSwitch: { to: string } | undefined;
	let inFlight = false;
	let backoffUntil: number | undefined;
	let skipBelow: number | undefined;
	/** Tokens before the last compaction, judged once the next usage figure exists. */
	let judge: number | undefined;
	let warnedNoNext = false;
	let warnedNoModel = false;
	let warnedFailure = false;

	/** Window and switch state for the next request. */
	const resolve = (ctx: ExtensionContext) => {
		const entries = ctx.sessionManager.getEntries() as SessionEntry[];
		const usage = ctx.getContextUsage();
		const tokens = typeof usage?.tokens === "number" ? usage.tokens : undefined;
		const live = peekNext(ctx);
		const next = live !== undefined ? { model: live, source: "live" } : nextModel(entries);
		let window: number | undefined = usage?.contextWindow && usage.contextWindow > 0 ? usage.contextWindow : undefined;
		let switching = false;
		if (next) {
			const parts = splitModelKey(next.model);
			const found = parts ? ctx.modelRegistry.find(parts.provider, parts.id) : undefined;
			if (found?.contextWindow && found.contextWindow > 0) window = found.contextWindow;
			const last = lastResponse(entries);
			switching = last !== undefined && last.key !== next.model;
		} else if (ctx.model?.provider === "router" && !warnedNoNext && entries.some((e) => (e as { type?: string }).type === "message")) {
			warnedNoNext = true;
			ctx.ui.notify(
				`compaction-percent: ${ctx.model.id} is a router model but no "${NEXT_ENTRY}" entry was published. ` +
					"Install git:github.com/excessivechaos/pi-subscription-router; until then the current model's window is used.",
				"warning",
			);
		}
		return { tokens, window, switching, next };
	};

	/**
	 * Why the next request will rewrite the whole prefix, if we can tell. Expiry is
	 * measured against the provider's TTL; `drift` is a system prompt that differs
	 * from the one the model was last sent — context files are re-read at session
	 * start, so an edited AGENTS.md changes the head under a warm cache.
	 */
	const bustReason = (ctx: ExtensionContext, cache: { cold: boolean }): BustReason | undefined => {
		// The user's own switch: this model has never seen the prefix, so the next request
		// writes all of it. Consumed here — one decision per switch, whether or not it fires.
		const switched = pendingSwitch;
		pendingSwitch = undefined;
		if (switched !== undefined) return "switch";
		if (cache.cold) return "expired";
		// Lazy: the baseline is read on first use, so this does not depend on which
		// session_start handler runs first.
		try {
			// No baseline: not a drift we can claim. A record whose own views disagree is
			// logged, not acted on — see `driftVerdict`.
			const localNow = promptFingerprint(ctx.getSystemPrompt());
			const verdict = driftVerdict(baseline, localNow);
			if (verdict === "drift") return "drift";
			if (verdict === "unconfirmed") {
				log(
					`drift-unconfirmed local=${localNow} baseline.local=${baseline.local ?? baseline.fingerprint} baseline.wire=${baseline.wire} sees=${baseline.sees ?? "none"} action=hold`,
				);
			}
			return undefined;
		} catch {
			return undefined;
		}
	};

	/**
	 * Whether the provider's cache entry for this session has expired, in which case the next request
	 * writes the whole prefix whatever we do. Measured from `freshnessAnchor`: a completed request or a
	 * successful `pi-cache-keepalive` warm, whichever is newer. A tool that ran for an hour still does
	 * not count as activity, but an idle session that someone kept warm does.
	 */
	const cacheState = (
		ctx: ExtensionContext,
		nextKey: string | undefined,
	): { cold: boolean; ageMs?: number; ttlMs: number; source: CacheAnchorSource } => {
		const retention = process.env.PI_CACHE_RETENTION === "long" ? "long" : "short";
		const parts = nextKey === undefined ? undefined : splitModelKey(nextKey);
		const model = (parts !== undefined ? ctx.modelRegistry.find(parts.provider, parts.id) : ctx.model) as
			| { promptCache?: { short?: number; long?: number } }
			| undefined;
		const ttlMs = (model?.promptCache?.[retention] ?? (retention === "long" ? 3600 : 300)) * 1000;
		const anchor = freshnessAnchor(ctx.sessionManager.getEntries() as SessionEntry[], {
			model: parts?.id ?? ctx.model?.id,
			provider: parts?.provider ?? ctx.model?.provider,
		});
		if (anchor.at === undefined) return { cold: false, ttlMs, source: anchor.source };
		const ageMs = Date.now() - anchor.at;
		return { cold: ageMs > ttlMs, ageMs, ttlMs, source: anchor.source };
	};

	/** The summarisers to try, in order, resolved against the registry. `"current"` is the next model. */
	const summaryModels = (ctx: ExtensionContext) => {
		const r = resolve(ctx);
		const currentKey = r.next?.model ?? (ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined);
		const keys = summariserKeys(config.compactionModels, currentKey);
		const resolved: { key: string; model: NonNullable<ReturnType<ExtensionContext["modelRegistry"]["find"]>> }[] = [];
		for (const key of keys) {
			const parts = splitModelKey(key);
			const model = parts ? ctx.modelRegistry.find(parts.provider, parts.id) : undefined;
			if (model) resolved.push({ key, model });
		}
		if (resolved.length === 0 && keys.length > 0 && !warnedNoModel) {
			warnedNoModel = true;
			ctx.ui.notify(
				`compaction-percent: none of ${keys.join(", ")} is available; pi summarises with its own model`,
				"warning",
			);
		}
		return resolved;
	};

	/**
	 * Try the configured summarisers in order. The first one that returns a summary wins; a failure
	 * moves to the next, so a dead provider or an exhausted window does not cost the compaction. When
	 * every entry fails the boundary writes nothing (pi's overflow recovery still covers the wall) and
	 * the pi-initiated path falls back to pi's own summariser.
	 */
	const summarise = async (
		ctx: ExtensionContext,
		messages: Parameters<typeof generateSummaryWithUsage>[0],
		previousSummary: string | undefined,
	): Promise<{ key: string; text: string; usage: Awaited<ReturnType<typeof generateSummaryWithUsage>>["usage"] } | undefined> => {
		const candidates = summaryModels(ctx);
		if (candidates.length === 0) return undefined;
		const signal = summarySignal!;
		const failures: string[] = [];
		for (const { key, model } of candidates) {
			try {
				signal.throwIfAborted();
				const result = await abortable(generateSummaryWithUsage(
					messages,
					model,
					undefined,
					undefined,
					undefined,
					signal,
					undefined,
					previousSummary,
					summariserThinking(config, key),
					ctx.modelRegistry.streamSimple.bind(ctx.modelRegistry) as never,
				), signal);
				signal.throwIfAborted();
				if (!result.text.trim()) throw new Error("empty summary");
				if (failures.length > 0) log(`  summariser ${key} worked after: ${failures.join("; ")}`);
				return { key, text: result.text, usage: result.usage };
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				failures.push(`${key}: ${message}`);
				if (signal.aborted) throw error;
				log(`  summariser ${key} failed: ${message}`);
			}
		}
		log(`  every summariser failed (${failures.join("; ")})`);
		return undefined;
	};

	/** Build the draft for one boundary, or explain why there is nothing to write. */
	const draftFor = async (ctx: ExtensionContext, decision: Extract<Decision, { compact: true }>, switching: boolean, nextKey: string | undefined) => {
		const candidates = summaryModels(ctx);
		if (candidates.length === 0) {
			log(`  no summariser available (${config.compactionModels.join(" -> ") || "empty list"}); nothing written`);
			return undefined;
		}
		const keep = (await readKeepRecent()) ?? 20_000;
		const cut = chooseCut(ctx.sessionManager.buildSessionProjection().entries, keep);
		if (!cut) {
			log("  nothing before the kept tail to summarise");
			skipBelow = Math.ceil(decision.tokens * 1.2);
			return undefined;
		}
		const started = Date.now();
		const result = await summarise(ctx, cut.messages, cut.previousSummary);
		if (!result) throw new Error(`no summariser answered (${config.compactionModels.join(", ")})`);
		ctx.ui.notify(
			`compaction-percent: ${decision.tier} compaction at ${fmt(decision.tokens)} of ${fmt(decision.window)} (${Math.round((decision.line / decision.window) * 100)}%)` +
				`${switching && nextKey ? `, before switching to ${nextKey}` : ""} · summary by ${result.key} in ${((Date.now() - started) / 1000).toFixed(1)}s`,
			"info",
		);
		return {
			type: "compaction" as const,
			summary: result.text,
			firstKeptEntryId: cut.firstKeptEntryId,
			usage: result.usage,
		};
	};

	/** `keepRecentTokens` from pi's settings, so the kept tail matches what pi would keep. */
	let keepRecentCache: number | undefined;
	const readKeepRecent = async (): Promise<number | undefined> => {
		if (keepRecentCache !== undefined) return keepRecentCache;
		try {
			const path = join(AGENT_DIR, "settings.json");
			const raw = JSON.parse(readFileSync(path, "utf-8")) as { compaction?: { keepRecentTokens?: number } };
			const v = raw.compaction?.keepRecentTokens;
			keepRecentCache = typeof v === "number" && v >= 0 ? v : undefined;
		} catch {}
		return keepRecentCache;
	};

	const atBoundary = async (
		boundary: Boundary,
		event: { entries: unknown[]; toolResults?: unknown[]; outcome?: string },
		ctx: ExtensionContext,
	) => {
		const r = resolve(ctx);
		if (judge !== undefined && r.tokens !== undefined && r.window !== undefined) {
			const floor = floorAfter(judge, r.tokens, r.window);
			if (floor !== undefined) {
				skipBelow = floor;
				log(`  last compaction did not shrink the context (${judge} -> ${r.tokens}); holding until ${floor}`);
			}
			judge = undefined;
		}
		if (closed || inFlight || ctx.signal?.aborted) return undefined;
		const cache = cacheState(ctx, r.next?.model);
		const decision = decide({
			config,
			boundary,
			tokens: r.tokens,
			window: r.window,
			switching: r.switching,
			loopContinues: boundary === "turn" ? (event.toolResults?.length ?? 0) > 0 && event.outcome === "completed" : undefined,
			// Mid-run the prompt cannot change; only expiry can bust it here.
			bust: cache.cold ? "expired" : undefined,
			now: Date.now(),
			backoffUntil,
			skipBelow,
		});
		log(
			`${boundary} tokens=${r.tokens} window=${r.window} next=${r.next?.model ?? "-"} switching=${r.switching} cold=${cache.cold}${cache.ageMs === undefined ? "" : ` age=${Math.round(cache.ageMs / 60_000)}m/${Math.round(cache.ttlMs / 60_000)}m`} src=${cache.source} -> ${decision.compact ? `${decision.tier} (line ${decision.line})` : decision.reason}`,
		);
		if (!decision.compact) return undefined;
		if (config.dryRun) {
			ctx.ui.notify(`compaction-percent: would ${decision.tier}-compact at ${fmt(decision.tokens)} (line ${fmt(decision.line)} of ${fmt(decision.window)})`, "info");
			return undefined;
		}
		inFlight = true;
		const attempt = beginAttempt(ctx);
		startIndicator(ctx, decision.bust === undefined ? decision.tier : `${decision.tier}:${decision.bust}`, decision.tokens);
		try {
			const draft = await draftFor(ctx, decision, r.switching, r.next?.model);
			attempt.signal.throwIfAborted();
			if (!draft) {
				log("  no draft written");
				return undefined;
			}
			log(`  draft written, firstKept=${draft.firstKeptEntryId} summaryChars=${draft.summary.length}`);
			skipBelow = undefined;
			judge = decision.tokens;
			warnedFailure = false;
			return { entries: [...(event.entries as never[]), draft] };
		} catch (error) {
			if (closed) return undefined;
			if (attempt.signal.aborted) {
				log("  canceled; the next qualifying boundary compacts again");
				return undefined;
			}
			log(`  summary failed: ${error instanceof Error ? error.message : String(error)}`);
			backOff();
			if (!warnedFailure) {
				warnedFailure = true;
				ctx.ui.notify(`compaction-percent: summary failed (${error instanceof Error ? error.message : String(error)}); retrying at the next boundary`, "error");
			}
			return undefined;
		} finally {
			attempt.finish();
			inFlight = false;
			stopIndicator(ctx);
		}
	};

	/**
	 * Pre-request compaction runs only in idle input hooks, never from an active-run hook.
	 */
	/**
	 * Read the session's own record once: the prompt the model was last sent, and the
	 * selected model it was sent under. A mismatch there is a user switch that no request
	 * has followed yet — `opus -> router/*`, `router/* -> opus`, or any other pair.
	 */
	let seeded = false;
	const seedFromRecord = (ctx: ExtensionContext): void => {
		if (seeded) return;
		seeded = true;
		try {
			const record = lastSentPromptRecord(ctx.sessionManager.getEntries() as never);
			sentPrompt = record.fingerprint;
			const currentKey = ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined;
			if (switchedSinceLastRequest(record, currentKey) && currentKey !== undefined) pendingSwitch = { to: currentKey };
		} catch {
			// No record: nothing to compare against.
		}
	};

	const compactUpFront = async (why: string, ctx: ExtensionContext): Promise<void> => {
		if (closed || !config.enabled || inFlight || ctx.signal?.aborted) return;
		seedFromRecord(ctx);
		const r = resolve(ctx);
		const cache = cacheState(ctx, r.next?.model);
		const bust = bustReason(ctx, cache);
		const decision = decide({
			config,
			boundary: "settle",
			tokens: r.tokens,
			window: r.window,
			switching: r.switching,
			bust,
			now: Date.now(),
			backoffUntil,
			skipBelow,
		});
		log(
			`upfront(${why}) bustLine=${config.bustTokens} tokens=${r.tokens} window=${r.window} switching=${r.switching} bust=${bust ?? "-"}${cache.ageMs === undefined ? "" : ` age=${Math.round(cache.ageMs / 60_000)}m`} src=${cache.source} -> ${decision.compact ? `${decision.tier}${decision.compact && decision.bust ? `:${decision.bust}` : ""} (line ${decision.line})` : decision.reason}`,
		);
		if (!decision.compact) return;
		if (config.dryRun) {
			ctx.ui.notify(
				`compaction-percent: would compact before the first request at ${fmt(decision.tokens)} (line ${fmt(decision.line)} of ${fmt(decision.window)})`,
				"info",
			);
			return;
		}
		inFlight = true;
		const attempt = beginAttempt(ctx);
		let notice: ReturnType<typeof setTimeout> | undefined;
		let deadline: ReturnType<typeof setTimeout> | undefined;
		const started = Date.now();
		let timedOut = false;
		// ctx.compact owns the native compaction indicator and Escape handler.
		try {
			// The wait does not end at the notice: the message is already held by pi's compaction lock,
			// so the only honest thing the deadline can do is say it is slow and keep waiting.
			const outcome = await abortable(new Promise<UpfrontOutcome>((done) => {
				ctx.compact({ onComplete: () => done("compacted"), onError: () => done("failed") });
				notice = setTimeout(() => {
					if (!closed && !attempt.signal.aborted) ctx.ui.notify(upfrontText("running", decision.tokens, decision.line, decision.window, Date.now() - started), "info");
				}, COMPACT_UPFRONT_NOTICE_MS);
				notice.unref?.();
				deadline = setTimeout(() => { timedOut = true; cancelActive?.(); ctx.abort(); }, COMPACT_UPFRONT_ABANDON_MS);
				deadline.unref?.();
			}), attempt.signal);
			if (outcome === "compacted") {
				judge = decision.tokens;
				skipBelow = undefined;
				warnedFailure = false;
			} else {
				// A failed attempt must not be restarted by the very next boundary.
				backOff();
			}
			log(`  upfront ${outcome} after ${((Date.now() - started) / 1000).toFixed(1)}s`);
			ctx.ui.notify(
				upfrontText(outcome, decision.tokens, decision.line, decision.window, Date.now() - started),
				outcome === "compacted" ? "info" : "warning",
			);
		} catch {
			if (!closed) {
				if (timedOut) {
					backOff();
					ctx.ui.notify(upfrontText("abandoned", decision.tokens, decision.line, decision.window, Date.now() - started), "warning");
				} else {
					log("  upfront canceled; sending the message uncompacted");
					ctx.ui.notify("compaction-percent: compaction canceled; sending your message. Compaction runs again at the next boundary", "info");
				}
			}
		} finally {
			clearTimeout(notice);
			clearTimeout(deadline);
			attempt.finish();
			inFlight = false;
			stopIndicator(ctx);
		}
	};

	// Soft boundary: the run is ending and nothing is in flight; the router's pending continuation, if
	// any, sees the compacted context because the boundary rebuilds it after every handler.
	pi.on("agent_before_settle", (event, ctx) => atBoundary("settle", event as never, ctx) as never);
	// Hard boundary: between the turns of a tool loop.
	pi.on("turn_end", (event, ctx) => atBoundary("turn", event as never, ctx) as never);
	// A model the user picked: this model has never seen the prefix, so the next request
	// writes all of it. Fires for any selected model — concrete or `router/*` — and never
	// for the router's own per-request choices, which do not change the selection.
	pi.on("model_select", (event) => {
		if (!isUserModelSwitch((event as { source?: unknown }).source)) return;
		const model = (event as { model?: { provider?: string; id?: string } }).model;
		pendingSwitch = { to: model?.provider && model.id ? `${model.provider}/${model.id}` : "unknown" };
		// Nothing is billed for a switch by itself; the next message pays. Decide there.
	});

	// The next run is about to build its request: if the user switched since the last one,
	// compact first. Idle switches that are never followed by a message cost nothing.
	pi.on("turn_start", (_event, ctx) => { ctx.ui.setWorkingVisible(true); });
	pi.on("before_agent_start", (_event, ctx) => { ctx.ui.setWorkingVisible(true); });
	// Native compact() waits for an active run to settle. Calling it from before_agent_start
	// deadlocks against that very handler. Input hooks run before the run is reserved.
	pi.on("input", async (event, ctx) => {
		if (!ctx.isIdle() || closed) return;
		// Compacted, canceled with Esc, or failed: the message goes through either way.
		await compactUpFront(pendingSwitch === undefined ? "request" : "switch", ctx);
	});

	// The model is about to be sent this prompt: remember it, so a later session start
	// can tell a re-read AGENTS.md from the prompt the cache was built on. Cached in
	// memory: the branch scan happens once per session, not once per request.
	pi.on("before_provider_request", (event, ctx) => {
		try {
			// The payload is the string the provider hashes, so it — not the locally
			// re-rendered prompt — is what the next session's drift check is measured against.
			const wireText = wireSystemPrompt((event as { payload?: unknown }).payload);
			const localText = ctx.getSystemPrompt();
			const fingerprint = wireText === undefined ? promptFingerprint(localText) : promptFingerprint(wireText);
			const local = promptFingerprint(localText);
			const sees = promptView(localText, wireText);
			if (sees === "differs" && !warnedDriftSource) {
				warnedDriftSource = true;
				const at = firstDifference(localText, wireText);
				const window = (text: string) => (at < 0 ? "" : JSON.stringify(text.slice(Math.max(0, at - 20), at + 20)));
				log(`drift-source local=${local} wire=${fingerprint} first-diff=${at} local@=${window(localText)} wire@=${window(wireText)}`);
			}
			if (sentPrompt === fingerprint) return;
			sentPrompt = fingerprint;
			baseline = { local, wire: wireText === undefined ? undefined : fingerprint, sees };
			pi.appendEntry(PROMPT_ENTRY, {
				fingerprint: local,
				local,
				wire: wireText === undefined ? undefined : fingerprint,
				sees,
				at: Date.now(),
				model: ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined,
			});
		} catch {
			// A fingerprint is a cost optimization, never a reason to fail a request.
		}
	});

	pi.on("session_start", async (_event, ctx) => {
		config = loadConfig();
		closed = false;
		seeded = false;
		pendingSwitch = undefined;
		// Baseline for the drift check: the prompt the model was last sent in this session.
		try {
			baseline = lastSentPromptRecord(ctx.sessionManager.getEntries() as never);
			sentPrompt = baseline.wire ?? baseline.local ?? baseline.fingerprint;
		} catch {
			baseline = {};
			sentPrompt = undefined;
		}
		warnedDriftSource = false;
		keepRecentCache = undefined;
		warnedNoNext = warnedNoModel = warnedFailure = false;
		skipBelow = backoffUntil = undefined;
		// Resume must leave the editor usable; decide only when a new request arrives.
	});
	// Esc is a stop request, never a reason to start more compaction work.
	pi.on("agent_settled", (event) => {
		if (event.aborted && inFlight) cancelActive?.();
	});
	pi.on("session_shutdown", (_event, ctx) => {
		cancelActive?.();
		closed = true;
		stopIndicator(ctx);
	});
	pi.on("session_compact", () => {
		skipBelow = undefined;
		judge = undefined;
	});

	// Pi-initiated compactions (/compact, threshold, overflow) get the same summariser.
	pi.on("session_before_compact", async (event, ctx) => {
		if (!config.enabled || config.dryRun) return undefined;
		const ownAttempt = summarySignal === undefined ? beginAttempt(ctx) : undefined;
		const signal = AbortSignal.any([event.signal, summarySignal!]);
		const failures: string[] = [];
		try {
			for (const { key, model } of summaryModels(ctx)) {
				try {
					signal.throwIfAborted();
					const result = await abortable(compact(
						event.preparation,
						model,
						undefined,
						undefined,
						event.customInstructions,
						signal,
						summariserThinking(config, key),
						ctx.modelRegistry.streamSimple.bind(ctx.modelRegistry) as never,
					), signal);
					signal.throwIfAborted();
					if (failures.length > 0) log(`  pi-initiated summary by ${key} after: ${failures.join("; ")}`);
					return { compaction: result };
				} catch (error) {
					const message = error instanceof Error ? error.message : String(error);
					failures.push(`${key}: ${message}`);
					if (signal.aborted) return { cancel: true };
					log(`  pi-initiated summariser ${key} failed: ${message}`);
				}
			}
			if (failures.length > 0) {
				ctx.ui.notify(`compaction-percent: no summariser answered (${failures.join("; ")}); pi summarises instead`, "warning");
			}
			if (signal.aborted) return { cancel: true };
			return undefined;
		} finally {
			ownAttempt?.finish();
		}
	});

	// ---- commands ----------------------------------------------------------------------------
	const statusText = (ctx: ExtensionContext) => {
		const r = resolve(ctx);
		const l = r.window === undefined ? undefined : lines(config, r.window, r.switching);
		const thinkingOverrides = Object.entries(config.compactionThinkingByModel)
			.map(([model, level]) => `${model}=${level}`)
			.join(", ");
		return [
			`compaction-percent ${config.enabled ? "on" : "off"}${backoffUntil !== undefined && Date.now() < backoffUntil ? ` (backing off ${Math.ceil((backoffUntil - Date.now()) / 1000)}s after a failure)` : ""} · soft ${fmt(config.softTokens)} · hard ${fmt(config.hardTokens)} (≤${Math.round(config.hardWindowFraction * 100)}% of window) · margin ${fmt(config.marginTokens)}${config.dryRun ? " · dry-run" : ""}`,
			`next model ${r.next ? `${r.next.model} (${r.next.source})` : ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : "—"}${r.switching ? " · SWITCHING" : ""} · window ${r.window === undefined ? "—" : r.window.toLocaleString()}`,
			`context ${r.tokens === undefined ? "—" : r.tokens.toLocaleString()}${l ? ` · soft line ${l.soft.toLocaleString()} · hard line ${l.hard.toLocaleString()}` : ""}`,
			`summaries by ${config.compactionModels.join(" -> ") || "(pi native)"} · thinking ${config.compactionThinking}${thinkingOverrides ? ` (overrides: ${thinkingOverrides})` : ""} · ${CONFIG_PATH}`,
		].join("\n");
	};

	const command = async (args: string, ctx: ExtensionContext) => {
		const [verb = "", ...rest] = args.trim().split(/\s+/);
		const value = rest.join(" ");
		const save = (next: CompactionPercentConfig, message: string) => {
			config = normalize(next);
			saveConfig(config);
			ctx.ui.notify(message, "info");
		};
		if (verb === "" || verb === "status") return ctx.ui.notify(statusText(ctx), "info");
		if (verb === "on" || verb === "off") {
			if (verb === "off") cancelActive?.();
			backoffUntil = undefined;
			return save({ ...config, enabled: verb === "on" }, `compaction-percent ${verb}`);
		}
		if (verb === "dry-run") return save({ ...config, dryRun: !config.dryRun }, `dry-run ${!config.dryRun ? "on" : "off"}`);
		if (verb === "thinking") {
			if (!THINKING_LEVELS.includes(value)) return ctx.ui.notify(`compaction-percent: thinking must be one of ${THINKING_LEVELS.join(", ")}`, "warning");
			return save({ ...config, compactionThinking: value }, `compaction-percent thinking ${value}`);
		}
		if (verb === "thinking-model" || verb === "thinking-models") {
			if (!value) return ctx.ui.notify(statusText(ctx), "info");
			if (value.trim() === "none") return save({ ...config, compactionThinkingByModel: {} }, "per-model summariser thinking overrides cleared");
			const overrides: Record<string, string> = {};
			for (const item of value.split(",")) {
				const split = item.lastIndexOf("=");
				const model = item.slice(0, split).trim();
				const level = item.slice(split + 1).trim();
				if (split < 1 || !model || !THINKING_LEVELS.includes(level)) {
					return ctx.ui.notify(`usage: /compact-pct thinking-model provider/model=level[,provider/model=level] · levels: ${THINKING_LEVELS.join(", ")}`, "error");
				}
				overrides[model] = level;
			}
			return save({ ...config, compactionThinkingByModel: overrides }, `per-model summariser thinking: ${Object.entries(overrides).map(([model, level]) => `${model}=${level}`).join(", ")}`);
		}
		if (verb === "model" || verb === "models") {
			if (!value) return ctx.ui.notify(statusText(ctx), "info");
			if (value.trim() === "none" || value.trim() === "pi") return save({ ...config, compactionModels: [] }, "summaries: pi native only");
			const models = readModels({ compactionModels: value.split(",").map((v) => v.trim()).filter(Boolean) });
			return save({ ...config, compactionModels: models }, `summaries by ${models.join(" -> ")}`);
		}
		if (verb === "hard" || verb === "forced") {
			const n = readTokens(value, 0);
			return n === 0 ? ctx.ui.notify("hard line: a token count, for example /compact-pct hard 300k", "error") : save({ ...config, hardTokens: n }, `hard line ${fmt(n)}`);
		}
		if (verb === "margin") {
			const n = readTokens(value, 0);
			return n === 0 ? ctx.ui.notify("margin: a token count, for example /compact-pct margin 50k", "error") : save({ ...config, marginTokens: n }, `margin ${fmt(n)}`);
		}
		if (verb === "fraction" || verb === "window") {
			const f = readFraction(value, 0);
			return f === 0 ? ctx.ui.notify("fraction: 0 < f ≤ 1, for example /compact-pct fraction 0.9", "error") : save({ ...config, hardWindowFraction: f }, `hard line caps at ${Math.round(f * 100)}% of the window`);
		}
		const n = readTokenArg(verb === "soft" ? value : verb);
		if (n === undefined) return ctx.ui.notify("usage: /compact-pct [status|<tokens, e.g. 250k>|soft <n>|hard <n>|margin <n>|fraction <f>|model <a,b,current|none>|thinking <level>|thinking-model <provider/model=level,...>|on|off|dry-run]", "error");
		return save({ ...config, softTokens: n }, `soft line ${fmt(n)}`);
	};
	pi.registerCommand("compaction-percent", { description: "Compaction thresholds: /compaction-percent [status|<soft%>|forced <n>|margin <n>|model <key>|on|off|line|dry-run]", handler: command });
	pi.registerCommand("compact-pct", { description: "Alias for /compaction-percent", handler: command });
}
