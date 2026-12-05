import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fetchGeminiUsage, geminiApiKey } from '../extensions/gemini.ts';
import { formatBalanceReport, formatBalanceStatus } from '../extensions/providers.ts';

const model = { provider: 'google', api: 'google-generative-ai', id: 'gemini-flash', baseUrl: 'https://generativelanguage.googleapis.com/v1beta' };
const key = 'a1.fake_gemini_inference_key';
const token = 'fake_google_oauth_token';
const binding = { gcloudAccount: 'reader@example.com' };
const project = '123456789';
const parent = `projects/${project}/locations/global`;
const name = `${parent}/keys/custom-resource-name`;
const uid = '00112233-4455-6677-8899-aabbccddeeff';
const metric = 'serviceruntime.googleapis.com/api/request_count';
const now = () => Date.parse('2026-03-09T09:38:22Z');
const interval = { startTime: '2026-03-08T09:33:00Z', endTime: '2026-03-09T09:33:00Z' };
const counts = (value = '123') => ({ timeSeries: [{ metric: { type: metric }, points: [{ interval, value: { int64Value: value } }] }] });

function fixture({ lookup = { parent, name }, metadata = { name, uid }, metrics = counts() } = {}) {
  const controller = new AbortController(), urls = [];
  const fetcher = async (url, init) => {
    urls.push(new URL(url));
    assert.equal(init.method, 'GET');
    assert.equal(init.redirect, 'error');
    assert.equal(init.signal, controller.signal);
    assert.equal(new Headers(init.headers).get('authorization'), `Bearer ${token}`);
    const body = [lookup, metadata, metrics][urls.length - 1];
    assert.notEqual(body, undefined);
    if (typeof body === 'function') return body(url);
    return Response.json(body);
  };
  const fetchUsage = () => fetchGeminiUsage(key, binding, controller.signal, {
    fetcher, now, accessToken: async (account, signal) => {
      assert.equal(account, binding.gcloudAccount);
      assert.equal(signal, controller.signal);
      return token;
    },
  });
  return { urls, controller, fetchUsage };
}

test('uses Pi’s resolved key only for official Gemini API routes', () => {
  const auth = { ok: true, apiKey: key };
  assert.equal(geminiApiKey(model, auth), key);
  assert.equal(geminiApiKey(model, { ...auth, headers: { 'X-Goog-API-Key': key } }), key);
  assert.throws(() => geminiApiKey({ ...model, provider: 'google-vertex' }, auth), /AI Studio provider/);
  assert.throws(() => geminiApiKey({ ...model, baseUrl: 'https://proxy.example' }, auth), /official/);
  assert.throws(() => geminiApiKey(model, { ...auth, baseUrl: 'https://generativelanguage.googleapis.com.example.test' }), /official/);
  assert.throws(() => geminiApiKey(model, { ...auth, headers: { Authorization: 'Bearer other' } }), /API key authentication/);
  assert.throws(() => geminiApiKey({ ...model, headers: { 'x-goog-api-key': 'other' } }, auth), /overridden/);
  assert.throws(() => geminiApiKey(model, { ...auth, headers: { 'x-goog-api-key': null } }), /overridden/);
});

test('matches the active key to the Monitoring credential UID and requests an exact 24-hour window', async () => {
  const f = fixture();
  const report = await f.fetchUsage();
  const [lookup, metadata, series] = f.urls;
  assert.equal(lookup.origin + lookup.pathname, 'https://apikeys.googleapis.com/v2/keys:lookupKey');
  assert.equal(lookup.searchParams.get('keyString'), key);
  assert.equal(metadata.href, `https://apikeys.googleapis.com/v2/${name}`);
  assert.equal(series.origin + series.pathname, `https://monitoring.googleapis.com/v3/projects/${project}/timeSeries`);
  const q = series.searchParams;
  for (const field of [`project = "${project}"`, `metric.type = "${metric}"`, 'resource.type = "consumed_api"',
    'resource.labels.service = "generativelanguage.googleapis.com"', `resource.labels.credential_id = "apikey:${uid}"`]) assert.ok(q.get('filter').includes(field));
  assert.equal(q.get('aggregation.alignmentPeriod'), '86400s');
  assert.equal(q.get('aggregation.perSeriesAligner'), 'ALIGN_SUM');
  assert.equal(q.get('aggregation.crossSeriesReducer'), 'REDUCE_SUM');
  for (const field of ['startTime', 'endTime']) assert.equal(Date.parse(q.get(`interval.${field}`)), Date.parse(interval[field]));
  assert.equal(report.kind, 'usage');
  assert.equal(formatBalanceStatus(report), 'gemini key 24h 123 req');
  assert.match(formatBalanceReport(report), /recorded for this key, across models and response codes/);
  assert.match(formatBalanceReport(report), /not remaining quota or spend/);
  assert.ok(!formatBalanceReport(report).includes(key));
});

test('no Monitoring series is unavailable, not zero; explicit exact integers stay exact', async () => {
  assert.equal(formatBalanceStatus(await fixture({ metrics: {} }).fetchUsage()), 'gemini key 24h n/a');
  assert.equal(formatBalanceStatus(await fixture({ metrics: counts('0') }).fetchUsage()), 'gemini key 24h 0 req');
  assert.equal(formatBalanceStatus(await fixture({ metrics: counts('9007199254740993') }).fetchUsage()), 'gemini key 24h 9007199254740993 req');
});

test('fails closed on a purged key, inconsistent project, or mismatched credential metadata', async () => {
  for (const lookup of [{ parent }, { parent: 'projects/2/locations/global', name }, { parent, name: `${name}?keyString=x` }]) {
    const f = fixture({ lookup });
    await assert.rejects(f.fetchUsage(), /no matching key resource/);
    assert.equal(f.urls.length, 1);
  }
  for (const metadata of [{ name, uid: 'invalid' }, { name, uid, deleteTime: '2026-03-08T00:00:00Z' }, { name: `${parent}/keys/elsewhere`, uid }]) {
    const f = fixture({ metadata });
    await assert.rejects(f.fetchUsage(), /no active key UID/);
    assert.equal(f.urls.length, 2);
  }
});

test('rejects incomplete, misaligned, and invalid request metrics', async () => {
  const result = counts();
  const valid = result.timeSeries[0];
  const wrongWindow = { ...valid, points: [{ ...valid.points[0], interval: { ...interval, startTime: interval.endTime } }] };
  for (const metrics of [{ ...result, nextPageToken: 'unexpected' }, { ...result, executionErrors: [{}] }, { ...result, unreachable: ['project'] },
    { timeSeries: [valid, valid] }, { timeSeries: [wrongWindow] }, counts('-1'), counts('9223372036854775808')]) {
    await assert.rejects(fixture({ metrics }).fetchUsage(), /Invalid Gemini request metrics/);
  }
});

test('lookup errors do not disclose the key, URL, token, or response body', async () => {
  for (const lookup of [url => { throw new Error(`${url} ${token}`); }, () => new Response(key, { status: 403 })]) {
    await assert.rejects(fixture({ lookup }).fetchUsage(), error => error.message === 'Gemini key lookup unavailable; check Google Cloud permissions' && !error.cause);
  }
  const f = fixture();
  f.controller.abort();
  await assert.rejects(f.fetchUsage(), { name: 'AbortError' });
  assert.equal(f.urls.length, 0);
});
