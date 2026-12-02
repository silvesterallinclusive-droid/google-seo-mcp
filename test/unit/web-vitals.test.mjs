import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { narrowOptions } from "../../dist/http.js";
import { createServer } from "../../dist/server.js";
import { registerWebVitalsTools } from "../../dist/tools/web-vitals.js";

const domain = "silvester-all-inclusive.de";
const page = `https://${domain}/hotel/`;
const tools = ["crux_get_history", "crux_get_web_vitals", "pagespeed_audit", "pagespeed_bulk_audit", "web_vitals_compare"];
const key = "test-key-not-a-real-credential";
const previous = {
  CRUX_API_KEY: process.env.CRUX_API_KEY,
  CRUX_API_KEY_FILE: process.env.CRUX_API_KEY_FILE,
  PAGESPEED_API_KEY: process.env.PAGESPEED_API_KEY,
  PAGESPEED_API_KEY_FILE: process.env.PAGESPEED_API_KEY_FILE,
  SEO_MCP_WEB_VITALS_HOSTS: process.env.SEO_MCP_WEB_VITALS_HOSTS,
};
before(() => {
  process.env.CRUX_API_KEY = key;
  process.env.PAGESPEED_API_KEY = key;
  delete process.env.CRUX_API_KEY_FILE;
  delete process.env.PAGESPEED_API_KEY_FILE;
  process.env.SEO_MCP_WEB_VITALS_HOSTS = domain;
});
after(() => {
  for (const [name, value] of Object.entries(previous)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

async function connect(t, server) {
  const [local, remote] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "web-vitals-test", version: "0" });
  await server.connect(remote);
  await client.connect(local);
  t.after(async () => { await client.close(); await server.close(); });
  return client;
}

async function stubbed(t, request) {
  const server = new McpServer({ name: "web-vitals-test", version: "0" });
  registerWebVitalsTools(server, [domain], request);
  return connect(t, server);
}

const call = (client, name, args) => client.callTool({ name, arguments: args });
function data(result) {
  assert.equal(Boolean(result.isError), false, result.content[0].text);
  return JSON.parse(result.content[0].text);
}
const json = (body, status = 200) => Response.json(body, { status });
const asDate = (text) => {
  const [year, month, day] = text.split("-").map(Number);
  return { year, month, day };
};
const window = (first, last) => ({ firstDate: asDate(first), lastDate: asDate(last) });
const sample = (p75) => ({ percentiles: { p75 } });
const series = (...p75s) => ({ percentilesTimeseries: { p75s } });
const cruxResult = (url, lcp) => ({
  record: {
    key: { url }, collectionPeriod: window("2026-10-04", "2026-10-31"),
    metrics: { largest_contentful_paint: sample(lcp), cumulative_layout_shift: sample("0.00") },
  },
});
const lighthouse = {
  lighthouseResult: {
    lighthouseVersion: "13.0",
    fetchTime: "2026-11-01T10:00:00Z",
    finalDisplayedUrl: page,
    categories: { performance: { score: 0.88, auditRefs: [{ id: "unused" }] } },
    audits: {
      "largest-contentful-paint": { id: "largest-contentful-paint", numericValue: 2400 },
      unused: { id: "unused", title: "Reduce unused JavaScript", score: 0.2, details: { type: "opportunity", overallSavingsMs: 180 } },
    },
  },
  loadingExperience: { id: page, overall_category: "FAST" },
};

test("the opt-in toolset adds exactly five read-only tools without changing GSC or GA4", async (t) => {
  const base = await connect(t, createServer({ readOnly: true, toolsets: ["gsc", "ga4"] }));
  const enabled = await connect(t, createServer({ readOnly: true, toolsets: ["gsc", "ga4", "webvitals"] }));
  const existing = (await base.listTools()).tools;
  const all = (await enabled.listTools()).tools;
  assert.ok(existing.some(({ name }) => name === "gsc_list_sites"));
  assert.ok(existing.some(({ name }) => name === "ga_run_report"));
  assert.deepEqual(all.filter(({ name }) => !tools.includes(name)), existing);
  const added = all.filter(({ name }) => tools.includes(name));
  assert.deepEqual(added.map(({ name }) => name).sort(), tools);
  assert.ok(added.every(({ annotations }) => annotations.readOnlyHint && !annotations.destructiveHint));
  const legacyEndpoint = new URL("https://mcp.example.com/mcp?toolsets=gsc,ga4");
  assert.deepEqual(narrowOptions({ toolsets: ["gsc", "ga4", "webvitals"] }, legacyEndpoint).toolsets, ["gsc", "ga4"]);
  delete process.env.SEO_MCP_WEB_VITALS_HOSTS;
  try {
    const disabled = await connect(t, createServer({ readOnly: true, toolsets: ["gsc", "ga4", "webvitals"] }));
    assert.deepEqual((await disabled.listTools()).tools, existing);
  } finally { process.env.SEO_MCP_WEB_VITALS_HOSTS = domain; }
});

test("only permitted HTTPS URLs reach the API, and scope is explicit", async (t) => {
  let requests = 0;
  const client = await stubbed(t, async (url, init) => {
    requests++;
    assert.equal(url, "https://chromeuxreport.googleapis.com/v1/records:queryRecord");
    assert.equal(new Headers(init.headers).get("x-goog-api-key"), key);
    assert.equal(init.redirect, "error");
    const body = JSON.parse(init.body);
    assert.equal(body.origin, `https://${domain}`);
    assert.equal("url" in body, false);
    assert.equal("formFactor" in body, false);
    return json({
      record: {
        key: { origin: body.origin },
        collectionPeriod: window("2026-10-04", "2026-10-31"),
        metrics: { cumulative_layout_shift: sample("0.00"), interaction_to_next_paint: sample("NaN") },
      },
    });
  });
  for (const url of [`https://${domain}.example.org/`, `https://user@${domain}/`, `http://${domain}/`, `https://${domain}:8443/`]) {
    assert.equal((await call(client, "crux_get_web_vitals", { url })).isError, true);
  }
  const result = data(await call(client, "crux_get_web_vitals", { url: page, scope: "origin", formFactor: "ALL" }));
  assert.equal(requests, 1);
  assert.equal(result.metrics.cls.p75, 0);
  assert.equal(result.metrics.inpMs.p75, null);
});

test("history sends the official weekly count and keeps missing values aligned", async (t) => {
  const client = await stubbed(t, async (url, init) => {
    assert.ok(url.endsWith(":queryHistoryRecord"));
    const body = JSON.parse(init.body);
    assert.equal(body.collectionPeriodCount, 40);
    assert.equal(body.url, page);
    assert.equal(body.formFactor, "DESKTOP");
    assert.equal("origin" in body, false);
    return json({ record: {
      key: { url: page },
      collectionPeriods: [window("2026-09-27", "2026-10-24"), window("2026-10-04", "2026-10-31")],
      metrics: { cumulative_layout_shift: series("0.04", "NaN"), largest_contentful_paint: series(null, 2200) },
    } });
  });
  const result = data(await call(client, "crux_get_history", { url: page, weeks: 40, formFactor: "DESKTOP" }));
  assert.deepEqual(result.periods.map(({ metrics }) => [metrics.lcpMs.p75, metrics.cls.p75]), [[null, 0.04], [2200, null]]);
});

test("a missing page record does not fall back, and the device comparison keeps the other device", async (t) => {
  const calls = [];
  const client = await stubbed(t, async (_url, init) => {
    const body = JSON.parse(init.body);
    assert.equal(body.url, page);
    calls.push(body.formFactor);
    return body.formFactor === "PHONE"
      ? json({ error: { status: "NOT_FOUND", message: key } }, 404)
      : json(cruxResult(page, 1800));
  });
  const missing = await call(client, "crux_get_web_vitals", { url: page });
  assert.equal(missing.isError, true);
  assert.match(missing.content[0].text, /No CrUX record/);
  assert.doesNotMatch(missing.content[0].text, new RegExp(key));
  const result = data(await call(client, "web_vitals_compare", { url: page, comparison: { mode: "devices" } }));
  assert.deepEqual(calls, ["PHONE", "PHONE", "DESKTOP"]);
  assert.equal(result.phone.status, "no_data");
  assert.equal(result.desktop.metrics.lcpMs.p75, 1800);
  assert.equal(result.desktopMinusPhone, null);
});

test("device deltas use only matching targets and collection periods", async (t) => {
  let matched = true;
  const client = await stubbed(t, async (_url, init) => {
    const phone = JSON.parse(init.body).formFactor === "PHONE";
    return json(cruxResult(phone || matched ? page : `https://${domain}/other/`, phone ? 2800 : 1600));
  });
  const args = { url: page, comparison: { mode: "devices" } };
  assert.deepEqual(data(await call(client, "web_vitals_compare", args)).desktopMinusPhone, { lcpMs: -1200, cls: 0, inpMs: null });
  matched = false;
  assert.equal(data(await call(client, "web_vitals_compare", args)).desktopMinusPhone, null);
});

test("before/after excludes windows touching the change day or straddling it", async (t) => {
  let ready = true;
  const client = await stubbed(t, async (_url, init) => {
    assert.equal(JSON.parse(init.body).collectionPeriodCount, 40);
    const collectionPeriods = [
      window("2026-09-28", "2026-10-25"), window("2026-10-05", "2026-11-01"),
      window("2026-10-26", "2026-11-22"), window("2026-11-02", "2026-11-29"),
    ];
    return json({ record: { key: { url: page }, collectionPeriods, metrics: { largest_contentful_paint: series(3200, 1000, 1200, ready ? 2100 : null) } } });
  });
  const args = { url: page, comparison: { mode: "before_after", changeDate: "2026-11-01" } };
  const result = data(await call(client, "web_vitals_compare", args));
  assert.equal(result.before.period.last, "2026-10-25");
  assert.equal(result.after.period.first, "2026-11-02");
  assert.equal(result.afterMinusBefore.lcpMs, -1100);
  ready = false;
  assert.equal(data(await call(client, "web_vitals_compare", args)).after, null);
});

test("PageSpeed sends a bounded Lighthouse-only request and drops reported field data", async (t) => {
  const client = await stubbed(t, async (url, init) => {
    const parsed = new URL(url);
    assert.equal(parsed.origin, "https://pagespeedonline.googleapis.com");
    assert.equal(parsed.pathname, "/pagespeedonline/v5/runPagespeed");
    assert.equal(parsed.searchParams.get("url"), page);
    assert.equal(parsed.searchParams.get("category"), "performance");
    assert.equal(parsed.searchParams.get("strategy"), "desktop");
    assert.equal(parsed.searchParams.has("key"), false);
    assert.equal(new Headers(init.headers).get("x-goog-api-key"), key);
    return json(lighthouse);
  });
  const result = data(await call(client, "pagespeed_audit", { url: page + "#intro", strategy: "desktop" }));
  assert.equal(result.performanceScore, 88);
  assert.equal(result.lab.lcpMs, 2400);
  assert.equal(result.lab.cls, null);
  assert.equal(result.opportunities[0].savingsMs, 180);
  assert.equal(result.field, undefined);
});

test("bulk deduplicates, reports timeouts, stops on quota and never emits raw errors", async (t) => {
  const calls = [];
  const url = (suffix) => `https://${domain}/${suffix}`;
  const client = await stubbed(t, async (requestUrl) => {
    const target = new URL(requestUrl).searchParams.get("url");
    calls.push(target);
    if (target === url("slow")) throw new Error(`Timed out with credential ${key}`);
    if (target === url("quota")) return json({ error: { status: "RESOURCE_EXHAUSTED", message: key } }, 429);
    return json(lighthouse);
  });
  assert.equal((await call(client, "pagespeed_bulk_audit", { urls: Array(6).fill(page) })).isError, true);
  const response = await call(client, "pagespeed_bulk_audit", { urls: [page, page + "#again", url("slow"), url("quota"), url("skipped")] });
  assert.doesNotMatch(response.content[0].text, new RegExp(key));
  const result = data(response);
  assert.deepEqual(calls, [page, url("slow"), url("quota")]);
  assert.deepEqual(result.results.map(({ status, reason }) => [status, reason]), [
    ["ok", undefined], ["error", "timeout"], ["error", "quota"], ["skipped", "quota"],
  ]);
});

test("missing and rejected keys are diagnosed without issuing keyless requests or returning credentials", async (t) => {
  let requests = 0;
  const client = await stubbed(t, async () => {
    requests++;
    return json({ error: { status: "INVALID_ARGUMENT", message: key, details: [{ reason: "API_KEY_INVALID" }] } }, 400);
  });
  delete process.env.PAGESPEED_API_KEY;
  try {
    const result = await call(client, "pagespeed_audit", { url: page });
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /Set PAGESPEED_API_KEY/);
    assert.equal(requests, 0);
  } finally { process.env.PAGESPEED_API_KEY = key; }
  const rejected = await call(client, "pagespeed_audit", { url: page });
  assert.equal(requests, 1);
  assert.equal(rejected.isError, true);
  assert.match(rejected.content[0].text, /rejected the credentials/);
  assert.doesNotMatch(rejected.content[0].text, new RegExp(key));
});

test("the concurrent audit limit covers both bulk and single calls", async (t) => {
  const released = Promise.withResolvers();
  const bothStarted = Promise.withResolvers();
  let requests = 0;
  const client = await stubbed(t, async () => {
    if (++requests === 2) bothStarted.resolve();
    await released.promise;
    return json(lighthouse);
  });
  const single = call(client, "pagespeed_audit", { url: page });
  const bulk = call(client, "pagespeed_bulk_audit", { urls: [page] });
  try {
    await bothStarted.promise;
    const rejected = await call(client, "pagespeed_audit", { url: page });
    assert.equal(rejected.isError, true);
    assert.match(rejected.content[0].text, /already running/);
    assert.equal(requests, 2);
  } finally { released.resolve(); }
  assert.equal(data(await single).performanceScore, 88);
  assert.equal(data(await bulk).results[0].status, "ok");
  assert.equal(data(await call(client, "pagespeed_audit", { url: page })).performanceScore, 88);
});

test("mounted keys are read from files without returning the path or contents", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "web-vitals-keys-"));
  const file = join(dir, "crux-api-key");
  writeFileSync(file, key + "\n");
  delete process.env.CRUX_API_KEY;
  process.env.CRUX_API_KEY_FILE = file;
  t.after(() => {
    process.env.CRUX_API_KEY = key;
    delete process.env.CRUX_API_KEY_FILE;
    rmSync(dir, { recursive: true, force: true });
  });
  const client = await stubbed(t, async (_url, init) => {
    assert.equal(new Headers(init.headers).get("x-goog-api-key"), key);
    return json(cruxResult(page, 1800));
  });
  const result = await call(client, "crux_get_web_vitals", { url: page });
  assert.equal(data(result).metrics.lcpMs.p75, 1800);
  assert.ok(!result.content[0].text.includes(key));
  process.env.CRUX_API_KEY_FILE = file + ".missing";
  const missing = await call(client, "crux_get_web_vitals", { url: page });
  assert.equal(missing.isError, true);
  assert.ok(!missing.content[0].text.includes(file));
});

test("an oversized CrUX response is discarded with a safe error", async (t) => {
  const client = await stubbed(t, async () => json({ record: { ignored: "x".repeat(1024 * 1024) } }));
  const result = await call(client, "crux_get_web_vitals", { url: page });
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /invalid response/);
});
