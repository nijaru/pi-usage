import { execFile } from "node:child_process";
import { homedir } from "node:os";
import { delimiter, isAbsolute } from "node:path";
import { getJsonHeaders, type Fetcher } from "./http.ts";
import { object, type ProviderModel, type ProviderReport, type ResolvedAuth } from "./providers.ts";

export interface GeminiUsageBinding { gcloudAccount: string; }
export const GEMINI_PROVIDER = "google";
const GEMINI_HOST = "generativelanguage.googleapis.com";
const KEYS_URL = "https://apikeys.googleapis.com/v2/";
const REQUEST_METRIC = "serviceruntime.googleapis.com/api/request_count";
const DAY_MS = 86_400_000;
// The metric is sampled every minute and can take another three minutes to arrive.
const LAG_MS = 300_000;
const KEY_RESOURCE = /^projects\/([1-9]\d{0,19})\/locations\/global\/keys\/[a-z0-9-]{1,63}$/;
const UID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

export function geminiApiKey(model: ProviderModel & { api: string; headers?: Record<string, string | null> }, auth: ResolvedAuth): string {
	if (model.provider !== GEMINI_PROVIDER || model.api !== "google-generative-ai") throw new Error("Gemini usage requires the Google AI Studio provider");
	for (const value of [model.baseUrl, auth.baseUrl ?? model.baseUrl]) {
		const url = URL.parse(value);
		if (!url || url.origin !== `https://${GEMINI_HOST}` || url.username || url.password) {
			throw new Error("Gemini usage requires the official Google AI Studio endpoint");
		}
	}
	const key = auth.apiKey;
	if (!auth.ok || !key || !/^[A-Za-z0-9._-]{20,256}$/.test(key)) throw new Error("Gemini API key unavailable");
	// Honor Pi's resolved auth, but decline routes with ambiguous SDK/header overrides.
	for (const headers of [model.headers, auth.headers]) {
		for (const [name, value] of Object.entries(headers ?? {})) {
			switch (name.toLowerCase()) {
				case "authorization": throw new Error("Gemini usage requires API key authentication");
				case "x-goog-api-key": if (value !== key) throw new Error("Gemini usage cannot match an overridden API key");
			}
		}
	}
	return key;
}

function gcloudAccessToken(account: string, signal: AbortSignal): Promise<string> {
	// Never resolve a gcloud executable relative to the project, and do not log CLI output.
	const PATH = (process.env.PATH ?? "").split(delimiter).filter(isAbsolute).join(delimiter);
	if (!PATH) return Promise.reject(new Error("gcloud is not available on PATH"));
	return new Promise((resolve, reject) => {
		execFile("gcloud", ["auth", "print-access-token", `--account=${account}`, "--quiet", "--verbosity=none", "--no-log-http"], {
			cwd: homedir(), env: { ...process.env, PATH }, signal, maxBuffer: 16_384,
		}, (error, stdout) => {
			const token = stdout.trim();
			if (error || !/^[A-Za-z0-9._~+/-]+={0,2}$/.test(token)) reject(new Error("Google Cloud login unavailable; check the configured gcloud account"));
			else resolve(token);
		});
	});
}

export async function fetchGeminiUsage(key: string, binding: GeminiUsageBinding, signal: AbortSignal, {
	fetcher = globalThis.fetch, accessToken = gcloudAccessToken, now = Date.now,
}: { fetcher?: Fetcher; accessToken?: typeof gcloudAccessToken; now?: () => number } = {}): Promise<ProviderReport> {
	signal.throwIfAborted();
	const token = await accessToken(binding.gcloudAccount, signal);
	const get = async (url: string, label: string): Promise<unknown> => {
		try { return await getJsonHeaders(url, { Authorization: `Bearer ${token}` }, signal, fetcher); }
		catch {
			// In particular, never surface native errors that may contain the lookup URL.
			signal.throwIfAborted();
			throw new Error(`${label} unavailable; check Google Cloud permissions`);
		}
	};
	// Google's documented lookup method requires the key in this query parameter.
	// It is sent only to the Google API Keys origin, with redirects disabled.
	const lookup = await get(`${KEYS_URL}keys:lookupKey?${new URLSearchParams({ keyString: key })}`, "Gemini key lookup");
	const name = object(lookup) && typeof lookup.name === "string" ? lookup.name : "";
	const project = KEY_RESOURCE.exec(name)?.[1];
	if (!project || !object(lookup) || lookup.parent !== `projects/${project}/locations/global`) throw new Error("Gemini key lookup returned no matching key resource");
	const metadata = await get(`${KEYS_URL}${name}`, "Gemini key metadata");
	if (!object(metadata) || metadata.name !== name || typeof metadata.uid !== "string" || !UID.test(metadata.uid) || metadata.deleteTime) {
		throw new Error("Gemini key metadata returned no active key UID");
	}
	const end = Math.floor((now() - LAG_MS) / 60_000) * 60_000, start = end - DAY_MS;
	const filter = [
		`project = "${project}"`, `metric.type = "${REQUEST_METRIC}"`, 'resource.type = "consumed_api"',
		`resource.labels.service = "${GEMINI_HOST}"`, `resource.labels.credential_id = "apikey:${metadata.uid}"`,
	].join(" AND ");
	const query = new URLSearchParams({
		filter, "interval.startTime": new Date(start).toISOString(), "interval.endTime": new Date(end).toISOString(),
		"aggregation.alignmentPeriod": "86400s", "aggregation.perSeriesAligner": "ALIGN_SUM", "aggregation.crossSeriesReducer": "REDUCE_SUM",
	});
	const payload = await get(`https://monitoring.googleapis.com/v3/projects/${project}/timeSeries?${query}`, "Gemini request metrics");
	const count = readRequestCount(payload, start, end);
	return {
		provider: GEMINI_PROVIDER, kind: "usage", amounts: [], capturedAt: now(),
		status: count === undefined ? "gemini key 24h n/a" : `gemini key 24h ${count} req`,
		lines: [
			count === undefined ? "Cloud Monitoring returned no request data for this key" : "Gemini API requests recorded for this key, across models and response codes",
			`24-hour window ending ${new Date(end).toISOString()} (Cloud Monitoring delay)`,
			"Request activity, not remaining quota or spend",
		],
	};
}

function readRequestCount(payload: unknown, start: number, end: number): string | undefined {
	const invalid = () => new Error("Invalid Gemini request metrics");
	const empty = (value: unknown) => value === undefined || (Array.isArray(value) && value.length === 0);
	if (!object(payload) || payload.nextPageToken || !empty(payload.executionErrors) || !empty(payload.unreachable)) throw invalid();
	if (payload.timeSeries === undefined) return undefined;
	if (!Array.isArray(payload.timeSeries)) throw invalid();
	if (payload.timeSeries.length === 0) return undefined;
	const [series] = payload.timeSeries;
	if (payload.timeSeries.length !== 1 || !object(series) || !object(series.metric) || series.metric.type !== REQUEST_METRIC || !Array.isArray(series.points) || series.points.length !== 1) throw invalid();
	const [point] = series.points;
	if (!object(point) || !object(point.interval) || !object(point.value)) throw invalid();
	const { startTime, endTime } = point.interval;
	const count = point.value.int64Value;
	if (typeof startTime !== "string" || Date.parse(startTime) !== start || typeof endTime !== "string" || Date.parse(endTime) !== end ||
		typeof count !== "string" || !/^(0|[1-9]\d{0,18})$/.test(count) || BigInt(count) > 9_223_372_036_854_775_807n) throw invalid();
	return count;
}
