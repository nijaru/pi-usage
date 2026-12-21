import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { ResolvedUsageConfig } from "./config.ts";
import { STATUS_KEY } from "./constants.ts";
import { accountIdFromAccessToken, fetchCodexUsage, formatUsageStatus, type CodexUsage } from "./usage.ts";
import {
	BALANCE_PROVIDERS, bearerToken, fetchBalance, fingerprint, formatBalanceReport, formatBalanceStatus,
	isBalanceProvider, officialIdentity, resolveCreditsKey, type ProviderReport,
} from "./providers.ts";

type PiModel = NonNullable<ExtensionContext["model"]>;
type Report = { codex: CodexUsage } | { balance: ProviderReport };
interface Cached { identity: string; fetchedAt: number; report: Report; stale?: boolean; }
interface Credential { identity: string; token: string; accountId?: string; creditsKey?: string; config: ResolvedUsageConfig; }
interface Refresh {
	identity: string;
	controller: AbortController;
	commands: ExtensionContext["ui"][];
	joinable: boolean;
	done?: Promise<void>;
}
interface ProviderState { latest: number; latestExplicit: number; value?: Cached; request?: Refresh; }
const errorMessage = (provider: string, error: unknown) => `${provider}: ${error instanceof Error ? error.message : "usage unavailable"}`;
const supported = (provider: string) => provider === "openai-codex" || isBalanceProvider(provider);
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
export function registerUsage(pi: ExtensionAPI, readConfig: (ctx: ExtensionContext) => ResolvedUsageConfig): void {
	let generation = 0;
	let active = false;
	let timer: ReturnType<typeof setTimeout> | undefined;
	let sequence = 0;
	const states = new Map<string, ProviderState>();
	const lastAttempt = new Map<string, number>();

	function stop(ctx: ExtensionContext): void {
		active = false;
		generation++;
		if (timer) clearTimeout(timer);
		timer = undefined;
		for (const state of states.values()) state.request?.controller.abort();
		states.clear(); lastAttempt.clear();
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
		const resolved = officialIdentity(model, auth);
		const creditsKey = resolveCreditsKey(resolved, config.openrouterCredits);
		return { token: resolved.token, creditsKey, config, identity: fingerprint(`${resolved.fingerprint}\0${model.baseUrl}\0${auth.baseUrl ?? model.baseUrl}\0${creditsKey ?? ""}`) };
	}

	function publish(ctx: ExtensionContext, model: PiModel, state: ProviderState, value?: Cached, unavailable = false): void {
		state.value = value;
		if (ctx.model?.provider !== model.provider || ctx.model.id !== model.id) return;
		const text = value ? status(value.report, value.stale) : unavailable ? `${model.provider} usage unavailable` : "";
		ctx.ui.setStatus(STATUS_KEY, display(text));
	}

	async function runRequest(ctx: ExtensionContext, model: PiModel, state: ProviderState, request: Refresh, auth: Credential): Promise<void> {
		const { provider } = model, { config } = auth, { controller } = request;
		const timeout = setTimeout(() => controller.abort(new Error("Usage request timed out")), config.requestTimeoutMs);
		const owns = () => states.get(provider) === state && state.request === request;
		const notify = (message: string, type: "info" | "error") => {
			for (const ui of request.commands) ui.notify(message, type);
		};
		try {
			let report: Report | undefined, failure: unknown;
			try {
				if (provider === "openai-codex") {
					report = { codex: await fetchCodexUsage({ accessToken: auth.token, accountId: auth.accountId!, usageUrl: config.usageUrl, timeoutMs: config.requestTimeoutMs, signal: controller.signal }) };
				} else {
					report = { balance: await fetchBalance({ provider, model, token: auth.token, fingerprint: auth.identity }, controller.signal, undefined, auth.creditsKey) };
				}
			} catch (error) {
				failure = error;
			}
			// A retry can supersede us while we validate either a report or a
			// stale fallback. Only the request still in this slot may publish.
			if (!owns()) return;
			if (!report) request.joinable = false;
			const current = await credential(ctx, model);
			if (!owns()) return;
			if (current.identity !== auth.identity) throw new DOMException("Account changed", "AbortError");
			request.joinable = false;
			if (report && request.commands.length && !controller.signal.aborted) {
				// Explicit reports need a final check immediately before notification.
				const final = await credential(ctx, model);
				if (!owns()) return;
				if (final.identity !== auth.identity) throw new DOMException("Account changed", "AbortError");
			}
			if (!report || controller.signal.aborted) {
				const value = state.value;
				publish(ctx, model, state, value && { ...value, stale: true }, true);
				notify(errorMessage(provider, failure ?? controller.signal.reason), "error");
				return;
			}
			publish(ctx, model, state, { identity: auth.identity, fetchedAt: Date.now(), report });
			if (request.commands.length) notify("codex" in report ? `Codex usage: ${status(report)}` : formatBalanceReport(report.balance), "info");
		} catch (error) {
			if (!owns()) return;
			publish(ctx, model, state, undefined);
			notify(errorMessage(provider, error), "error");
		} finally {
			clearTimeout(timeout);
			if (owns()) state.request = undefined;
		}
	}

	async function refreshProvider(ctx: ExtensionContext, model: PiModel, explicit: boolean): Promise<void> {
		const { provider } = model;
		let state = states.get(provider);
		if (!state) {
			state = { latest: 0, latestExplicit: 0 };
			states.set(provider, state);
		}
		// Polls supersede older polls, but only a newer command can retire a
		// command outright. A late command must still match the poll's account.
		const lookup = ++sequence;
		let auth: Credential | undefined, failure: unknown;
		try { auth = await credential(ctx, model); }
		catch (error) { failure = error; }
		if (states.get(provider) !== state || lookup < (explicit ? state.latestExplicit : state.latest)) return;
		if (explicit) state.latestExplicit = lookup;
		if (lookup < state.latest) {
			if (!auth || auth.identity !== (state.request?.identity ?? state.value?.identity)) {
				ctx.ui.notify(errorMessage(provider, failure ?? new Error("Account changed")), "error");
				return;
			}
		} else state.latest = lookup;

		const cancel = (error: unknown) => {
			const pending = state.request;
			if (!pending) return;
			state.request = undefined;
			pending.controller.abort();
			if (!explicit) for (const ui of pending.commands) ui.notify(errorMessage(provider, error), "error");
		};
		if (!auth) {
			cancel(failure);
			publish(ctx, model, state, undefined, !(failure instanceof Error && failure.name === "AbortError"));
			if (explicit) ctx.ui.notify(errorMessage(provider, failure), "error");
			return;
		}
		if (state.value && state.value.identity !== auth.identity) publish(ctx, model, state, undefined);
		const pending = state.request;
		if (pending && pending.identity !== auth.identity) {
			cancel(new Error("Account changed"));
		} else if (pending && (!explicit || pending.joinable)) {
			if (explicit) pending.commands.push(ctx.ui);
			return pending.done;
		}
		const now = Date.now();
		if (!explicit) {
			const { pollIntervalMs } = auth.config;
			if (state.value && now - state.value.fetchedAt < pollIntervalMs) {
				publish(ctx, model, state, state.value);
				return;
			}
			const last = lastAttempt.get(auth.identity);
			if (last !== undefined && now - last < Math.min(5000, pollIntervalMs)) return;
			lastAttempt.set(auth.identity, now);
			if (lastAttempt.size > 32) lastAttempt.delete(lastAttempt.keys().next().value!);
		}
		const request: Refresh = {
			identity: auth.identity, controller: new AbortController(), commands: explicit ? [ctx.ui] : [], joinable: true,
		};
		state.request = request;
		request.done = runRequest(ctx, model, state, request, auth);
		return request.done;
	}

	async function refresh(ctx: ExtensionContext): Promise<void> {
		const model = ctx.model;
		if (!canPoll(ctx) || !model || !supported(model.provider)) return;
		if (!readConfig(ctx).enabled) { if (active) stop(ctx); return; }
		if (!active) { start(ctx); return; }
		await refreshProvider(ctx, model, false);
	}
	/** Reschedule from the current config after every refresh. */
	function schedule(ctx: ExtensionContext): void {
		if (timer) clearTimeout(timer);
		timer = undefined;
		if (!active) return;
		const { pollIntervalMs } = readConfig(ctx), owner = generation;
		// A slow response or /usage can move expiry past the existing timer.
		// Wait only the remaining lifetime, not another full polling interval.
		const cached = ctx.model && states.get(ctx.model.provider)?.value;
		const age = cached && !cached.stale ? Date.now() - cached.fetchedAt : 0;
		const delay = age > 0 && age < pollIntervalMs ? pollIntervalMs - age : pollIntervalMs;
		timer = setTimeout(async () => {
			if (owner !== generation) return;
			await refresh(ctx);
			// A model/session replacement may have installed a new polling loop
			// while authentication was pending. Never replace that loop with ours.
			if (owner === generation) schedule(ctx);
		}, delay);
		timer.unref?.();
	}
	function start(ctx: ExtensionContext): void {
		stop(ctx);
		if (!canPoll(ctx)) return;
		const config = readConfig(ctx);
		if (!config.enabled || !ctx.model || !supported(ctx.model.provider)) return;
		active = true;
		schedule(ctx);
		void refresh(ctx);
	}
	function choose(ctx: ExtensionContext, provider: string): PiModel | undefined {
		if (ctx.model?.provider === provider) return ctx.model;
		return ctx.modelRegistry.getAvailable().find(model => model.provider === provider);
	}
	pi.registerCommand("usage", {
		description: "Show quota or balance: /usage [provider|all]",
		handler: async (args, ctx) => {
			if (!ctx.hasUI) throw new Error("/usage requires an interactive UI");
			const selected = args.trim() || ctx.model?.provider;
			if (!selected || (selected !== "all" && !supported(selected))) {
				ctx.ui.notify(`Usage is available for openai-codex, ${BALANCE_PROVIDERS.join(", ")}.`, "warning");
				return;
			}
			const providers = selected === "all"
				? [...new Set([ctx.model?.provider, ...ctx.modelRegistry.getAvailable().map(model => model.provider)])].filter((provider): provider is string => Boolean(provider && supported(provider)))
				: [selected];
			const owner = generation;
			if (!providers.length) { ctx.ui.notify("No supported authenticated providers configured", "warning"); return; }
			let next = 0;
			await Promise.all(Array.from({ length: Math.min(2, providers.length) }, async () => {
				while (next < providers.length && owner === generation) {
					const provider = providers[next++], model = choose(ctx, provider);
					if (!model) { ctx.ui.notify(`${provider}: no authenticated model configured`, "warning"); continue; }
					await refreshProvider(ctx, model, true);
				}
			}));
			// The active footer may predate a slower report. Clear a changed account
			// without repeating any billing request or touching a newer cached value.
			if (owner !== generation || selected !== "all" || !ctx.model) return;
			const model = ctx.model, state = states.get(model.provider);
			const value = state?.value;
			if (!state || !value) return;
			let same = false;
			try { same = (await credential(ctx, model)).identity === value.identity; } catch { /* Missing auth invalidates the old footer too. */ }
			if (owner === generation && state.value === value && !same) publish(ctx, model, state, undefined);
		},
	});
	pi.on("session_start", async (_event, ctx) => { start(ctx); });
	pi.on("model_select", async (_event, ctx) => { start(ctx); });
	// Pi defers runs requested by other settled handlers until every handler
	// finishes, so awaiting a network refresh here would delay their continuations.
	pi.on("agent_settled", (_event, ctx) => { void refresh(ctx); });
	pi.on("session_shutdown", async (_event, ctx) => { stop(ctx); });
}
