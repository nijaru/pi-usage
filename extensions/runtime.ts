import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { ResolvedUsageConfig } from "./config.ts";
import { STATUS_KEY } from "./constants.ts";
import { fetchGeminiUsage, geminiApiKey, GEMINI_PROVIDER } from "./gemini.ts";
import { accountIdFromAccessToken, fetchCodexUsage, formatUsageStatus, type CodexUsage } from "./usage.ts";
import {
	BALANCE_PROVIDERS, bearerToken, fetchBalance, fingerprint, formatBalanceReport, formatBalanceStatus,
	isBalanceProvider, officialIdentity, resolveCreditsKey, type ProviderReport,
} from "./providers.ts";

type PiModel = NonNullable<ExtensionContext["model"]>;
type Report = { codex: CodexUsage } | { balance: ProviderReport };
interface Cached { identity: string; fetchedAt: number; report: Report; stale?: boolean; }
interface Credential { identity: string; token: string; accountId?: string; creditsKey?: string; config: ResolvedUsageConfig; }
const supported = (provider: string) => provider === "openai-codex" || provider === GEMINI_PROVIDER || isBalanceProvider(provider);
const configured = (provider: string, config: ResolvedUsageConfig) => supported(provider) && (provider !== GEMINI_PROVIDER || !!config.geminiUsage);
const GEMINI_SETUP = "Configure geminiUsage in your user pi-usage.json to report Gemini API key activity";
// RPC clients can have a UI too, but background polling belongs to the interactive TUI.
const canPoll = (ctx: ExtensionContext) => ctx.mode === "tui" && ctx.hasUI;
const status = (report: Report, stale = false) => {
	const text = "codex" in report ? formatUsageStatus(report.codex) : formatBalanceStatus(report.balance);
	// A short left marker survives Pi's right-side footer truncation.
	return text && stale ? `stale · ${text}` : text;
};
/** Footer values carry a leading separator; notifications and reports use `status` directly. */
const display = (text: string) => text ? `· ${text}` : undefined;

/**
 * Bound an auth resolution so a stalled credential resolver cannot hang a
 * handler. `Promise.race` cannot cancel the resolver, but it stops us waiting.
 */
function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const timeout = new Promise<never>((_, reject) => {
		timer = setTimeout(() => reject(new Error("Operation timed out")), ms);
		timer.unref?.();
	});
	return Promise.race([promise, timeout]).finally(() => { if (timer) clearTimeout(timer); });
}

/** One owner for refreshes, cancellation, identity checks, and the existing footer slot. */
export function registerUsage(pi: ExtensionAPI, readConfig: (ctx: ExtensionContext) => ResolvedUsageConfig, queryGemini = fetchGeminiUsage): void {
	let generation = 0;
	let active = false;
	let timer: ReturnType<typeof setTimeout> | undefined;
	const cache = new Map<string, Cached>();
	const requests = new Map<string, { identity: string; controller: AbortController; promise: Promise<Cached> }>();
	const controllers = new Set<AbortController>();
	const lastAttempt = new Map<string, number>();

	function stop(ctx: ExtensionContext): void {
		active = false;
		generation++;
		if (timer) clearTimeout(timer);
		timer = undefined;
		for (const controller of controllers) controller.abort();
		controllers.clear(); requests.clear(); cache.clear(); lastAttempt.clear();
		ctx.ui.setStatus(STATUS_KEY, undefined);
	}
	async function credential(ctx: ExtensionContext, model: PiModel): Promise<Credential> {
		let auth;
		try { auth = await withTimeout(ctx.modelRegistry.getApiKeyAndHeaders(model), readConfig(ctx).requestTimeoutMs); }
		catch { throw new Error("Provider authentication unavailable"); }
		if (!auth.ok) throw new Error("Provider authentication unavailable");
		// Auth may run a slow command. Read preferences/bindings only afterward,
		// and reject a model whose route changed while its auth was resolving.
		const config = readConfig(ctx), current = choose(ctx, model.provider);
		if (!config.enabled) throw new Error("Usage display is disabled");
		if (!current || current.id !== model.id || current.api !== model.api || current.baseUrl !== model.baseUrl || JSON.stringify(current.headers) !== JSON.stringify(model.headers)) {
			throw new DOMException("Provider routing changed", "AbortError");
		}
		if (model.provider === "openai-codex") {
			for (const value of [model.baseUrl, auth.baseUrl ?? model.baseUrl, config.usageUrl]) {
				const url = new URL(value);
				if (url.origin !== "https://chatgpt.com" || url.username || url.password) throw new Error("Codex usage requires the official ChatGPT origin");
			}
			const token = bearerToken(auth);
			// Keep an explicit header distinct from an absent one: a valid string
			// wins, an explicit null/invalid value never revives from the JWT, and
			// only a genuinely absent header falls back to the token claims.
			const accountEntry = Object.entries(auth.headers ?? {}).find(([key]) => key.toLowerCase() === "chatgpt-account-id");
			const accountId = accountEntry
				? typeof accountEntry[1] === "string" ? accountEntry[1] : undefined
				: token ? accountIdFromAccessToken(token) : undefined;
			if (!token || !accountId) throw new Error("Codex account unavailable");
			return { token, accountId, config, identity: fingerprint(`${model.provider}\0${model.baseUrl}\0${auth.baseUrl ?? model.baseUrl}\0${config.usageUrl}\0${token}\0${accountId}`) };
		}
		if (model.provider === GEMINI_PROVIDER) {
			if (!config.geminiUsage) throw new Error(GEMINI_SETUP);
			const token = geminiApiKey(model, auth);
			return { token, config, identity: fingerprint(`${model.provider}\0${model.baseUrl}\0${auth.baseUrl ?? model.baseUrl}\0${token}\0${config.geminiUsage.gcloudAccount}`) };
		}
		const resolved = officialIdentity(model, auth);
		const creditsKey = resolveCreditsKey(resolved, config.openrouterCredits);
		return { token: resolved.token, creditsKey, config, identity: fingerprint(`${resolved.fingerprint}\0${model.baseUrl}\0${auth.baseUrl ?? model.baseUrl}\0${creditsKey ?? ""}`) };
	}

	async function query(ctx: ExtensionContext, model: PiModel, force = false, preAuth?: Credential): Promise<Cached> {
		const owner = generation;
		const auth = preAuth ?? await credential(ctx, model);
		const config = auth.config;
		if (owner !== generation) throw new DOMException("Session changed", "AbortError");
		const previous = cache.get(model.provider);
		if (previous && previous.identity !== auth.identity) {
			cache.delete(model.provider);
			if (ctx.model?.provider === model.provider) ctx.ui.setStatus(STATUS_KEY, undefined);
		}
		if (!force && previous?.identity === auth.identity && Date.now() - previous.fetchedAt < config.pollIntervalMs) return previous;
		const pending = requests.get(model.provider);
		if (pending?.identity === auth.identity) return pending.promise;
		pending?.controller.abort();
		const controller = new AbortController();
		controllers.add(controller);
		const timeout = setTimeout(() => controller.abort(new Error("Usage request timed out")), config.requestTimeoutMs);
		const promise = (async (): Promise<Cached> => {
			try {
				let result: Report;
				if (model.provider === "openai-codex") {
					result = { codex: await fetchCodexUsage({ accessToken: auth.token, accountId: auth.accountId!, usageUrl: config.usageUrl, timeoutMs: config.requestTimeoutMs, signal: controller.signal }) };
				} else if (model.provider === GEMINI_PROVIDER) {
					result = { balance: await queryGemini(auth.token, config.geminiUsage!, controller.signal) };
				} else {
					result = { balance: await fetchBalance({ provider: model.provider, model, token: auth.token, fingerprint: auth.identity }, controller.signal, undefined, auth.creditsKey) };
				}
				controller.signal.throwIfAborted();
				const current = await credential(ctx, model).catch(() => undefined);
				// Revalidation is asynchronous too: the deadline or a newer request
				// may have retired this result while authentication was pending.
				controller.signal.throwIfAborted();
				if (owner !== generation || current?.identity !== auth.identity) {
					const cached = cache.get(model.provider);
					if (owner === generation && cached?.identity === auth.identity) discard(ctx, model, cached);
					throw new DOMException("Account or session changed", "AbortError");
				}
				const value: Cached = { identity: auth.identity, fetchedAt: Date.now(), report: result };
				cache.set(model.provider, value);
				if (cache.size > 32) cache.delete(cache.keys().next().value!);
				return value;
			} catch (error) {
				if (owner === generation && requests.get(model.provider)?.controller === controller && cache.get(model.provider)?.identity === auth.identity) {
					const value = cache.get(model.provider)!;
					value.stale = true;
				}
				throw error;
			} finally {
				clearTimeout(timeout); controllers.delete(controller);
				if (requests.get(model.provider)?.controller === controller) requests.delete(model.provider);
			}
		})();
		requests.set(model.provider, { identity: auth.identity, controller, promise });
		return promise;
	}

	async function refresh(ctx: ExtensionContext): Promise<void> {
		const model = ctx.model, owner = generation;
		if (!canPoll(ctx) || !model || !supported(model.provider)) return;
		const config = readConfig(ctx);
		if (!config.enabled || !configured(model.provider, config)) { if (active) stop(ctx); return; }
		// Enabling the extension at runtime starts polling even without a
		// session/model event; start() schedules from the current interval.
		if (!active) { start(ctx); return; }
		try {
			// Back off failures between frequent tool/assistant turns, but still check account identity.
			const auth = await credential(ctx, model);
			if (owner !== generation) return;
			const cached = cache.get(model.provider);
			if (cached && cached.identity !== auth.identity) { cache.delete(model.provider); ctx.ui.setStatus(STATUS_KEY, undefined); }
			const key = auth.identity;
			if (Date.now() - (lastAttempt.get(key) ?? 0) < Math.min(5000, config.pollIntervalMs)) return;
			lastAttempt.set(key, Date.now());
			if (lastAttempt.size > 32) lastAttempt.delete(lastAttempt.keys().next().value!);
			const value = await query(ctx, model, false, auth);
			if (owner === generation && ctx.model?.provider === model.provider && ctx.model?.id === model.id) ctx.ui.setStatus(STATUS_KEY, display(status(value.report, value.stale)));
		} catch (error) {
			if (owner !== generation) return;
			const cancelled = error instanceof Error && error.name === "AbortError";
			const value = cache.get(model.provider);
			// Recheck identity even on failures; a stale display must never belong to another account.
			let same = false;
			try { same = value?.identity === (await credential(ctx, model)).identity; } catch { /* Unavailable auth clears old values. */ }
			if (owner !== generation) return;
			ctx.ui.setStatus(STATUS_KEY, value && same ? display(status(value.report, value.stale || !cancelled)) : cancelled ? undefined : display(`${model.provider} usage unavailable`));
		}
	}
	/** Reschedule from the current config after every refresh. */
	function schedule(ctx: ExtensionContext): void {
		if (timer) clearTimeout(timer);
		timer = undefined;
		if (!active) return;
		const config = readConfig(ctx), owner = generation;
		timer = setTimeout(async () => {
			if (owner !== generation) return;
			await refresh(ctx);
			// A model/session replacement may have installed a new polling loop
			// while authentication was pending. Never replace that loop with ours.
			if (owner === generation) schedule(ctx);
		}, config.pollIntervalMs);
		timer.unref?.();
	}
	function start(ctx: ExtensionContext): void {
		stop(ctx);
		if (!canPoll(ctx)) return;
		const config = readConfig(ctx);
		if (!config.enabled || !ctx.model || !configured(ctx.model.provider, config)) return;
		active = true;
		schedule(ctx);
		void refresh(ctx);
	}
	function choose(ctx: ExtensionContext, provider: string): PiModel | undefined {
		if (ctx.model?.provider === provider) return ctx.model;
		return ctx.modelRegistry.getAvailable().find(model => model.provider === provider);
	}
	function discard(ctx: ExtensionContext, model: PiModel, value: Cached): void {
		const cached = cache.get(model.provider);
		// A concurrent refresh may already own a newer account's value.
		if (cached && cached.identity !== value.identity) return;
		cache.delete(model.provider);
		if (ctx.model?.provider === model.provider) ctx.ui.setStatus(STATUS_KEY, undefined);
	}
	pi.registerCommand("usage", {
		description: "Show provider quota, balance, or activity: /usage [provider|all]",
		handler: async (args, ctx) => {
			if (!ctx.hasUI) throw new Error("/usage requires an interactive UI");
			const selected = args.trim() || ctx.model?.provider;
			if (!selected || (selected !== "all" && !supported(selected))) {
				ctx.ui.notify(`Usage is available for openai-codex, ${BALANCE_PROVIDERS.join(", ")}, and google (opt-in).`, "warning");
				return;
			}
			const config = readConfig(ctx);
			if (selected === GEMINI_PROVIDER && !config.geminiUsage) {
				if (ctx.model?.provider === GEMINI_PROVIDER) stop(ctx);
				ctx.ui.notify(GEMINI_SETUP, "warning");
				return;
			}
			const providers = selected === "all"
				? [...new Set([ctx.model?.provider, ...ctx.modelRegistry.getAvailable().map(model => model.provider)])].filter((provider): provider is string => Boolean(provider && configured(provider, config)))
				: [selected];
			const owner = generation;
			if (!providers.length) { ctx.ui.notify("No supported authenticated providers configured", "warning"); return; }
			let next = 0;
			await Promise.all(Array.from({ length: Math.min(2, providers.length) }, async () => {
				while (next < providers.length && owner === generation) {
					const provider = providers[next++], model = choose(ctx, provider);
					if (!model) { ctx.ui.notify(`${provider}: no authenticated model configured`, "warning"); continue; }
					let value: Cached | undefined;
					try {
						value = await query(ctx, model, true);
						const current = choose(ctx, provider);
						if (!current || current.id !== model.id || (await credential(ctx, current)).identity !== value.identity) {
							throw new DOMException("Account or authentication changed", "AbortError");
						}
						if (owner !== generation) return;
						// Publish immediately after this account's validation. Holding a
						// validated report behind another provider's async work is unsafe.
						if (ctx.model?.provider === model.provider && ctx.model?.id === model.id) ctx.ui.setStatus(STATUS_KEY, display(status(value.report)));
						ctx.ui.notify("codex" in value.report ? `Codex usage: ${status(value.report)}` : formatBalanceReport(value.report.balance), "info");
					} catch (error) {
						if (owner !== generation) return;
						if (value) discard(ctx, model, value);
						ctx.ui.notify(`${provider}: ${error instanceof Error ? error.message : "usage unavailable"}`, "error");
					}
				}
			}));
			// The active footer may predate a slower report. Clear a changed account
			// without repeating any billing request or touching a newer cached value.
			if (owner !== generation || selected !== "all" || !ctx.model) return;
			const model = ctx.model, value = cache.get(model.provider);
			if (!value) return;
			let same = false;
			try { same = (await credential(ctx, model)).identity === value.identity; } catch { /* Missing auth invalidates the old footer too. */ }
			if (owner === generation && !same) discard(ctx, model, value);
		},
	});
	pi.on("session_start", async (_event, ctx) => { start(ctx); });
	pi.on("model_select", async (_event, ctx) => { start(ctx); });
	// Pi defers runs requested by other settled handlers until every handler
	// finishes, so awaiting a network refresh here would delay their continuations.
	pi.on("agent_settled", (_event, ctx) => { void refresh(ctx); });
	pi.on("session_shutdown", async (_event, ctx) => { stop(ctx); });
}
