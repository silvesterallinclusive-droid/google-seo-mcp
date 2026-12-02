import { readFileSync } from "node:fs";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { envValue } from "../env.js";
import { heartbeat, round, tool } from "../util.js";
import { cruxRating } from "./analysis.js";
import { failedAuditsByCategory, type PsiResponse } from "./web.js";

const CRUX = "https://chromeuxreport.googleapis.com/v1/records";
const PSI = "https://pagespeedonline.googleapis.com/pagespeedonline/v5/runPagespeed";
const METRICS = {
  largest_contentful_paint: "lcpMs",
  interaction_to_next_paint: "inpMs",
  cumulative_layout_shift: "cls",
} as const;
const labels = Object.values(METRICS);
const MAX_BULK_URLS = 5;
const MAX_CONCURRENT_AUDITS = 2;
const AUDIT_TIMEOUT_MS = 150_000;
let activeAudits = 0;

const scopeSchema = z.enum(["url", "origin"]).default("url");
const deviceSchema = z.enum(["PHONE", "DESKTOP", "TABLET", "ALL"]).default("PHONE");
const strategySchema = z.enum(["mobile", "desktop"]).default("mobile");
const dateSchema = z.iso.date();
type Device = z.output<typeof deviceSchema>;
type Target = { scope: z.output<typeof scopeSchema>; value: string };
type GoogleDate = { year: number; month: number; day: number };
type GooglePeriod = { firstDate?: GoogleDate; lastDate?: GoogleDate };
type CruxRecord = {
  key?: { url?: string; origin?: string };
  collectionPeriod?: GooglePeriod;
  collectionPeriods?: GooglePeriod[];
  metrics?: Record<string, {
    percentiles?: { p75?: unknown };
    percentilesTimeseries?: { p75s?: unknown[] };
  }>;
};
type PageSpeedResponse = PsiResponse & {
  lighthouseResult?: { fetchTime?: string; finalUrl?: string; finalDisplayedUrl?: string; runtimeError?: { code?: string } };
};
type ApiFailureCode = "auth" | "quota" | "no_data" | "timeout" | "unavailable" | "busy" | "audit_failed" | "invalid_request";

class ApiFailure extends Error {
  constructor(readonly code: ApiFailureCode, message: string) { super(message); }
}

function apiKey(name: "CRUX_API_KEY" | "PAGESPEED_API_KEY", service: string): string {
  let key = envValue(name);
  const file = envValue(`${name}_FILE`);
  if (!key && file) {
    try { key = readFileSync(file, "utf8").trim(); }
    catch { throw new ApiFailure("auth", `Could not read the file configured in ${name}_FILE.`); }
  }
  if (!key || !/^[a-zA-Z0-9_-]{1,256}$/.test(key)) {
    throw new ApiFailure("auth", `Set ${name} or ${name}_FILE in the deployment and enable the ${service} API.`);
  }
  return key;
}

async function boundedJson(response: Response, maxBytes: number): Promise<unknown> {
  const reader = response.body?.getReader();
  if (!reader) throw new Error("Missing response body");
  const decoder = new TextDecoder();
  let text = "";
  let bytes = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return JSON.parse(text + decoder.decode());
    bytes += value.byteLength;
    if (bytes > maxBytes) {
      await reader.cancel();
      throw new Error("Response exceeds the size limit");
    }
    text += decoder.decode(value, { stream: true });
  }
}

function googleDate(value?: GoogleDate): string | null {
  if (!value) return null;
  const iso = [String(value.year).padStart(4, "0"), String(value.month).padStart(2, "0"), String(value.day).padStart(2, "0")].join("-");
  return dateSchema.safeParse(iso).success ? iso : null;
}

function period(value?: GooglePeriod) {
  return { first: googleDate(value?.firstDate), last: googleDate(value?.lastDate) };
}

function numeric(value: unknown): number | null {
  if (typeof value !== "number" && (typeof value !== "string" || !/^\d+(?:\.\d+)?$/.test(value))) return null;
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 ? number : null;
}

function measurements(record: CruxRecord, index?: number) {
  return Object.fromEntries(Object.entries(METRICS).map(([name, label]) => {
    const metric = record.metrics?.[name];
    const p75 = numeric(index === undefined ? metric?.percentiles?.p75 : metric?.percentilesTimeseries?.p75s?.[index]);
    return [label, { p75, rating: cruxRating(label, p75) }] as const;
  }));
}

function deltas(before: ReturnType<typeof measurements>, after: ReturnType<typeof measurements>) {
  return Object.fromEntries(labels.map((label) => {
    const first = before[label].p75;
    const last = after[label].p75;
    return [label, first === null || last === null ? null : round(last - first, 4)];
  }));
}

function apiError(service: string, status: number, error: unknown): ApiFailure {
  const info = error as { status?: string; errors?: { reason?: string }[]; details?: { reason?: string }[] } | undefined;
  const reasons = [info?.errors, info?.details].flatMap((entries) => Array.isArray(entries) ? entries.map((entry) => entry?.reason ?? "") : []);
  const quota = info?.status === "RESOURCE_EXHAUSTED"
    || reasons.some((reason) => /^(rateLimitExceeded|userRateLimitExceeded|dailyLimitExceeded|quotaExceeded|RATE_LIMIT_EXCEEDED|QUOTA_EXCEEDED)$/i.test(reason));
  if (status === 429 || quota) return new ApiFailure("quota", `${service} quota reached. Check the project's quotas before trying again.`);
  if (status === 401 || status === 403 || reasons.some((reason) => reason.startsWith("API_KEY_"))) {
    return new ApiFailure("auth", `${service} rejected the credentials. Check the API enablement and key restrictions.`);
  }
  if (status === 400) return new ApiFailure("invalid_request", `${service} rejected the input.`);
  if (status === 404 && service === "CrUX") return new ApiFailure("no_data", "No CrUX record for this URL or origin and device. An origin query is available separately.");
  return new ApiFailure("unavailable", `${service} did not return usable data (HTTP ${status}).`);
}

async function requestGoogle<T>(
  request: typeof fetch, service: string, url: string, key: string, timeoutMs: number, signal?: AbortSignal, body?: unknown,
): Promise<T> {
  let response: Response;
  let data: T & { error?: unknown };
  const deadline = AbortSignal.timeout(timeoutMs);
  const requestSignal = signal ? AbortSignal.any([signal, deadline]) : deadline;
  try {
    response = await request(url, {
      method: body === undefined ? "GET" : "POST",
      headers: { Accept: "application/json", "x-goog-api-key": key, ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
      redirect: "error",
      signal: requestSignal,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    try { data = await boundedJson(response, service === "CrUX" ? 1024 * 1024 : 50 * 1024 * 1024) as typeof data; }
    catch {
      if (requestSignal.aborted) throw requestSignal.reason;
      if (!response.ok) throw apiError(service, response.status, undefined);
      throw new ApiFailure("unavailable", `${service} returned an invalid response.`);
    }
  } catch (error) {
    if (signal?.aborted) throw new ApiFailure("timeout", `${service} request cancelled or batch time limit reached.`);
    if (deadline.aborted || error instanceof Error && /time(?:d)? out|timeout/i.test(error.message)) {
      throw new ApiFailure("timeout", `${service} request timed out.`);
    }
    if (error instanceof ApiFailure) throw error;
    throw new ApiFailure("unavailable", `${service} request failed.`);
  }
  if (!response.ok || data?.error) throw apiError(service, response.status, data?.error);
  if (!data || typeof data !== "object") throw new ApiFailure("unavailable", `${service} returned an invalid response.`);
  return data;
}

export function registerWebVitalsTools(
  server: McpServer,
  allowedHosts: readonly string[],
  request: typeof fetch = fetch,
) {
  const urlSchema = z.string().max(2048).refine((value) => {
    const url = URL.parse(value);
    return url !== null && url.protocol === "https:" && !url.username && !url.password && !url.port
      && allowedHosts.includes(url.hostname);
  }, "Use an HTTPS URL on a configured audit host with no credentials or custom port.");
  const targetSchema = { url: urlSchema, scope: scopeSchema };
  function target(url: string, scope: Target["scope"]): Target {
    const parsed = new URL(url);
    parsed.hash = "";
    return { scope, value: scope === "origin" ? parsed.origin : parsed.href };
  }

  async function crux(target: Target, device: Device, signal?: AbortSignal, weeks?: number) {
    const key = apiKey("CRUX_API_KEY", "Chrome UX Report");
    const method = weeks === undefined ? "queryRecord" : "queryHistoryRecord";
    const { record } = await requestGoogle<{ record?: CruxRecord }>(request, "CrUX", `${CRUX}:${method}`, key, 25_000, signal, {
      [target.scope]: target.value,
      ...(device === "ALL" ? {} : { formFactor: device }),
      metrics: Object.keys(METRICS),
      ...(weeks === undefined ? {} : { collectionPeriodCount: weeks }),
    });
    if (!record) throw new ApiFailure("unavailable", "CrUX returned no record.");
    return record;
  }

  async function snapshot(chosen: Target, device: Device, signal?: AbortSignal) {
    const record = await crux(chosen, device, signal);
    return { status: "ok" as const, formFactor: device, matchedTarget: record.key?.[chosen.scope] ?? null, period: period(record.collectionPeriod), metrics: measurements(record) };
  }

  async function history(chosen: Target, device: Device, weeks: number, signal?: AbortSignal) {
    const record = await crux(chosen, device, signal, weeks);
    const periods = (record.collectionPeriods ?? []).map((value, index) => ({ period: period(value), metrics: measurements(record, index) }));
    return { matchedTarget: record.key?.[chosen.scope] ?? null, periods };
  }

  async function audit(url: string, strategy: z.output<typeof strategySchema>, signal?: AbortSignal) {
    const key = apiKey("PAGESPEED_API_KEY", "PageSpeed Insights");
    if (signal?.aborted) throw new ApiFailure("timeout", "PageSpeed Insights batch time limit reached or request cancelled.");
    if (activeAudits >= MAX_CONCURRENT_AUDITS) throw new ApiFailure("busy", "Two PageSpeed Insights audits are already running on this server process.");
    activeAudits++;
    try {
      const params = new URLSearchParams({ url, strategy, category: "performance" });
      const response = await requestGoogle<PageSpeedResponse>(request, "PageSpeed Insights", `${PSI}?${params}`, key, AUDIT_TIMEOUT_MS, signal);
      const lighthouse = response.lighthouseResult;
      if (!lighthouse || lighthouse.runtimeError?.code || !lighthouse.audits) {
        throw new ApiFailure("audit_failed", "Lighthouse did not complete the audit.");
      }
      const value = (id: string) => numeric(lighthouse.audits?.[id]?.numericValue);
      const score = numeric(lighthouse.categories?.performance?.score);
      const opportunities = Object.values(lighthouse.audits).flatMap((item) => {
        const savingsMs = item.details?.type === "opportunity" ? numeric(item.details.overallSavingsMs) : null;
        return savingsMs && savingsMs > 0 ? [{ id: item.id, title: item.title, savingsMs: Math.round(savingsMs) }] : [];
      }).sort((left, right) => right.savingsMs - left.savingsMs).slice(0, 5);
      return {
        url, strategy,
        finalUrl: lighthouse.finalDisplayedUrl ?? lighthouse.finalUrl ?? null,
        fetchedAt: lighthouse.fetchTime ?? null,
        lighthouseVersion: lighthouse.lighthouseVersion ?? null,
        performanceScore: score === null ? null : Math.round(score * 100),
        lab: { lcpMs: value("largest-contentful-paint"), cls: value("cumulative-layout-shift"), fcpMs: value("first-contentful-paint"), tbtMs: value("total-blocking-time"), speedIndexMs: value("speed-index") },
        failedAudits: failedAuditsByCategory(lighthouse, 8).performance ?? [],
        opportunities,
      };
    } finally { activeAudits--; }
  }

  server.registerTool("crux_get_web_vitals", {
    description: "Get the latest 28-day CrUX p75 of LCP, INP and CLS for an allowed page or origin. URL requests never fall back to origin data.",
    inputSchema: { ...targetSchema, formFactor: deviceSchema },
  }, tool(async (args, { signal }) => {
    const chosen = target(args.url, args.scope);
    return { target: chosen, ...await snapshot(chosen, args.formFactor, signal) };
  }));

  server.registerTool("crux_get_history", {
    description: "Get up to 40 weekly CrUX points with explicit 28-day collection periods and null values for missing metrics.",
    inputSchema: { ...targetSchema, formFactor: deviceSchema, weeks: z.number().int().min(1).max(40).default(12) },
  }, tool(async (args, { signal }) => {
    const chosen = target(args.url, args.scope);
    return { target: chosen, formFactor: args.formFactor, ...await history(chosen, args.formFactor, args.weeks, signal) };
  }));

  server.registerTool("pagespeed_audit", {
    description: "Run one Google PageSpeed Insights performance audit. Returns Lighthouse lab measurements and the top failed performance checks.",
    inputSchema: { url: urlSchema, strategy: strategySchema },
  }, tool(async (args, extra) => {
    const stop = heartbeat(extra, "Waiting for PageSpeed Insights");
    try { return await audit(target(args.url, "url").value, args.strategy, extra.signal); }
    finally { stop(); }
  }));

  server.registerTool("pagespeed_bulk_audit", {
    description: "Run up to five distinct PageSpeed Insights audits sequentially on one device. Returns each completed result and explains any skipped or failed audit.",
    inputSchema: { urls: z.array(urlSchema).min(1).max(MAX_BULK_URLS), strategy: strategySchema },
  }, tool(async (args, extra) => {
    const stop = heartbeat(extra, "Running PageSpeed Insights batch");
    const deadline = AbortSignal.timeout(180_000);
    const signal = extra.signal ? AbortSignal.any([deadline, extra.signal]) : deadline;
    try {
      const urls = [...new Set(args.urls.map((url) => target(url, "url").value))];
      const results = [];
      let blocked: ApiFailureCode | undefined;
      for (const url of urls) {
        if (blocked || signal.aborted) {
          results.push({ url, status: "skipped", reason: blocked ?? "timeout" });
          continue;
        }
        try { results.push({ status: "ok", ...await audit(url, args.strategy, signal) }); }
        catch (error) {
          if (!(error instanceof ApiFailure)) throw error;
          results.push({ url, status: "error", reason: error.code, message: error.message });
          if (["quota", "auth", "busy"].includes(error.code)) blocked = error.code;
        }
      }
      return { strategy: args.strategy, results };
    } finally { stop(); }
  }));

  server.registerTool("web_vitals_compare", {
    description: "Compare current CrUX phone and desktop measurements or compare non-overlapping 28-day field windows before and after a deployment date.",
    inputSchema: {
      ...targetSchema,
      comparison: z.discriminatedUnion("mode", [
        z.object({ mode: z.literal("devices") }),
        z.object({ mode: z.literal("before_after"), changeDate: dateSchema, formFactor: deviceSchema }),
      ]),
    },
  }, tool(async (args, { signal }) => {
    const chosen = target(args.url, args.scope);
    const comparison = args.comparison;
    if (comparison.mode === "devices") {
      const readDevice = async (device: Device) => {
        try { return await snapshot(chosen, device, signal); }
        catch (error) {
          if (error instanceof ApiFailure && error.code === "no_data") return { status: "no_data" as const, formFactor: device };
          throw error;
        }
      };
      const phone = await readDevice("PHONE");
      const desktop = await readDevice("DESKTOP");
      const aligned = phone.status === "ok" && desktop.status === "ok" && phone.matchedTarget !== null
        && phone.matchedTarget === desktop.matchedTarget && phone.period.first !== null && phone.period.last !== null
        && phone.period.first === desktop.period.first && phone.period.last === desktop.period.last;
      return { target: chosen, phone, desktop, desktopMinusPhone: aligned ? deltas(phone.metrics, desktop.metrics) : null };
    }
    const { matchedTarget, periods } = await history(chosen, comparison.formFactor, 40, signal);
    const hasMeasurements = ({ metrics }: typeof periods[number]) => labels.some((label) => metrics[label].p75 !== null);
    const before = [...periods].reverse().find((entry) => entry.period.last && entry.period.last < comparison.changeDate && hasMeasurements(entry)) ?? null;
    const after = periods.find((entry) => entry.period.first && entry.period.first > comparison.changeDate && hasMeasurements(entry)) ?? null;
    return {
      target: chosen, matchedTarget, formFactor: comparison.formFactor, changeDate: comparison.changeDate, before, after,
      afterMinusBefore: before && after ? deltas(before.metrics, after.metrics) : null,
      note: "The 28-day windows exclude the deployment day. Differences alone do not establish the deployment's effect.",
    };
  }));
}
