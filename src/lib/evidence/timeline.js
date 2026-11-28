// LaunchGuard Pro — U2 risk timeline (LAUNCHGUARD_PRO_PREP.md §9 U2).
//
// Renders one mint's stored watch history (the Step-9 state-file
// format, see validation/step9-watch-batch.md) into a portable
// artefact: a JSON timeline object plus a self-contained static HTML
// view (single file, inline CSS, no external resources, no
// JavaScript). The timeline shows what was actually observed:
// every observation in order, every alert-trigger event with its
// timestamp and that report's digest, observation gaps drawn as
// gaps (never interpolated, never smoothed), and memo-anchor links
// for stored reports that carry an anchor signature.
//
// Alert events are reconstructed honestly from what the state file
// persists: the watch engine stores fired transition signatures in
// `alerted_signatures` and not-yet-confirmed transitions in
// `pending`. A fired alert is attributed to the observation pair
// whose structured diff (watch.js computeCandidates — the same pure
// function the engine uses) reproduces its signature; a signature
// that matches no stored pair is listed as unmatched rather than
// being given an invented timestamp.

import { computeCandidates } from "../ops/watch.js";
import { explorerUrlForSignature } from "../memo.js";

export const TIMELINE_KIND = "launchguard-timeline";
export const TIMELINE_VERSION = 1;

// Gap rule: an interval between consecutive observations is a gap
// when it is strictly greater than GAP_MULTIPLE times the median of
// all consecutive-observation intervals for this mint. The rule and
// the computed median are recorded on every timeline object.
export const GAP_MULTIPLE = 3;

export class TimelineError extends Error {
  constructor(kind, message) {
    super(message);
    this.name = "TimelineError";
    this.kind = kind;
  }
}

function escapeHtml(value) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function parseTime(ts) {
  const ms = typeof ts === "string" ? Date.parse(ts) : NaN;
  return Number.isFinite(ms) ? ms : null;
}

function median(numbers) {
  if (!numbers.length) return null;
  const sorted = [...numbers].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function anchorOf(observation) {
  const raw = observation?.anchor ?? observation?.report?.anchor ?? null;
  if (!raw) return null;
  const signature = typeof raw === "string" ? raw : raw.signature;
  if (typeof signature !== "string" || !signature) return null;
  const cluster = observation?.report?.cluster ?? "mainnet-beta";
  return { signature, cluster, explorer_url: explorerUrlForSignature(signature, cluster) };
}

/**
 * Build the JSON timeline object for one mint from a parsed watch
 * state object.
 * @param {object} state  parsed state file ({ mints: { <mint>: entry } })
 * @param {string} mint
 * @param {{ gapMultiple?: number, now?: () => number }} [options]
 * @returns {object} the timeline object
 * @throws {TimelineError} kind "mint_not_found" when the mint is absent
 */
export function buildTimeline(state, mint, options = {}) {
  const gapMultiple = options.gapMultiple ?? GAP_MULTIPLE;
  const entry = state?.mints?.[mint];
  if (!entry) {
    throw new TimelineError(
      "mint_not_found",
      `Mint ${mint} is not present in the watch state file; no timeline can be rendered for a mint that was never watched.`,
    );
  }
  const cluster = entry.history?.find((o) => o?.report?.cluster)?.report.cluster ?? "mainnet-beta";

  const observations = (entry.history ?? []).map((obs, index) => ({
    index,
    kind: obs?.kind ?? null,
    timestamp: obs?.timestamp ?? null,
    slot: obs?.slot ?? null,
    score: obs?.score ?? null,
    band: obs?.band ?? null,
    gate: obs?.gate ?? null,
    gates_fired: obs?.gatesFired ?? [],
    flag_keys: obs?.flagKeys ?? [],
    digest: obs?.digest ?? null,
    scan_path: obs?.scanPath ?? null,
    calls_used: obs?.callsUsed ?? null,
    error: obs?.kind === "error" ? (obs?.error ?? null) : null,
    anchor: anchorOf(obs ?? {}),
  }));

  // --- gaps: absences stay absences ---------------------------------
  const timed = observations
    .map((o) => ({ o, ms: parseTime(o.timestamp) }))
    .filter((x) => x.ms !== null);
  const intervals = [];
  for (let i = 1; i < timed.length; i++) intervals.push(timed[i].ms - timed[i - 1].ms);
  const medianIntervalMs = median(intervals.filter((n) => n > 0));
  const gaps = [];
  if (medianIntervalMs !== null && medianIntervalMs > 0) {
    for (let i = 1; i < timed.length; i++) {
      const duration = timed[i].ms - timed[i - 1].ms;
      if (duration > gapMultiple * medianIntervalMs) {
        gaps.push({
          after_index: timed[i - 1].o.index,
          before_index: timed[i].o.index,
          from_timestamp: timed[i - 1].o.timestamp,
          to_timestamp: timed[i].o.timestamp,
          duration_ms: duration,
          multiple_of_median: Math.round((duration / medianIntervalMs) * 100) / 100,
        });
      }
    }
  }

  // --- alert events ---------------------------------------------------
  // Fired alerts: re-derive candidate transitions between consecutive
  // report observations with the engine's own pure diff and keep the
  // ones whose signature the state file recorded as alerted.
  const alertedSignatures = Array.isArray(entry.alerted_signatures) ? entry.alerted_signatures : [];
  const alertedSet = new Set(alertedSignatures);
  const reportObs = (entry.history ?? []).filter((o) => o?.kind === "report");
  const alerts = [];
  const matched = new Set();
  for (let i = 1; i < reportObs.length; i++) {
    const prev = reportObs[i - 1];
    const curr = reportObs[i];
    let candidates = [];
    try {
      candidates = computeCandidates(prev, curr, mint, parseTime(curr.timestamp) ?? Date.now());
    } catch {
      candidates = [];
    }
    for (const cand of candidates) {
      if (alertedSet.has(cand.signature) && !matched.has(cand.signature)) {
        matched.add(cand.signature);
        alerts.push({
          status: "fired",
          trigger: cand.trigger,
          signature: cand.signature,
          headline: cand.headline,
          detail: cand.detail,
          from: cand.from,
          to: cand.to,
          timestamp: curr.timestamp ?? null,
          digest: curr.digest ?? null,
        });
      }
    }
  }
  const unmatchedAlertedSignatures = alertedSignatures.filter((s) => !matched.has(s));

  // Pending transitions: seen once, not yet confirmed by a second
  // consecutive observation (hysteresis) — shown as pending, never
  // presented as fired alerts.
  const pending = Object.values(entry.pending ?? {}).map((p) => ({
    status: "pending",
    trigger: p?.trigger ?? null,
    signature: p?.signature ?? null,
    headline: p?.headline ?? null,
    detail: p?.detail ?? null,
    from: p?.from ?? null,
    to: p?.to ?? null,
    first_seen_at: p?.firstSeenAt ?? null,
    digest: observations.find((o) => o.timestamp === p?.firstSeenAt)?.digest ?? null,
  }));
  alerts.push(...pending);

  // --- interleaved event stream --------------------------------------
  const events = [];
  const gapAfter = new Map(gaps.map((g) => [g.after_index, g]));
  for (const o of observations) {
    events.push({ type: o.kind === "error" ? "error-observation" : "observation", ...o });
    if (gapAfter.has(o.index)) events.push({ type: "gap", ...gapAfter.get(o.index) });
  }
  for (const a of alerts) events.push({ type: "alert", ...a });
  events.sort((a, b) => {
    const ta = parseTime(a.timestamp ?? a.first_seen_at ?? a.to_timestamp) ?? 0;
    const tb = parseTime(b.timestamp ?? b.first_seen_at ?? b.to_timestamp) ?? 0;
    return ta - tb;
  });

  return {
    kind: TIMELINE_KIND,
    version: TIMELINE_VERSION,
    mint,
    cluster,
    generated_at: new Date(options.now ? options.now() : Date.now()).toISOString(),
    observation_count: observations.length,
    report_count: observations.filter((o) => o.kind === "report").length,
    error_count: observations.filter((o) => o.kind === "error").length,
    gap_rule: {
      multiple: gapMultiple,
      median_interval_ms: medianIntervalMs,
      basis: "an interval between consecutive observations is a gap when it is strictly greater than the multiple times the median of all consecutive-observation intervals; gaps are shown as gaps — nothing is interpolated or smoothed",
    },
    observations,
    gaps,
    alerts,
    unmatched_alerted_signatures: unmatchedAlertedSignatures,
    events,
  };
}

// ---------------------------------------------------------------------------
// Static HTML view — single file, inline CSS, zero JavaScript, zero
// external resources. Every mint/report-derived string is escaped:
// report fields are untrusted text, never raw markup.
// ---------------------------------------------------------------------------

export function renderTimelineHtml(timeline) {
  const e = escapeHtml;
  const rows = [];
  for (const ev of timeline.events) {
    if (ev.type === "observation") {
      const anchor = ev.anchor?.explorer_url
        ? ` · <a href="${e(ev.anchor.explorer_url)}">memo anchor</a>`
        : "";
      rows.push(
        `<tr class="obs"><td>${e(ev.timestamp)}</td><td>${e(ev.score ?? "—")}</td><td>${e(ev.band ?? "—")}</td><td class="digest">${e(ev.digest ?? "—")}</td><td>report${anchor}</td></tr>`,
      );
    } else if (ev.type === "error-observation") {
      rows.push(
        `<tr class="err"><td>${e(ev.timestamp)}</td><td colspan="3">scan error — ${e(ev.error?.kind ?? "unknown")}: ${e(ev.error?.message ?? "")}</td><td>error</td></tr>`,
      );
    } else if (ev.type === "gap") {
      rows.push(
        `<tr class="gap"><td colspan="5">— observation gap: no scans between ${e(ev.from_timestamp)} and ${e(ev.to_timestamp)} (${e(ev.multiple_of_median)}× the median interval). Unknown territory — nothing is interpolated. —</td></tr>`,
      );
    } else if (ev.type === "alert") {
      rows.push(
        `<tr class="alert"><td>${e(ev.timestamp ?? ev.first_seen_at)}</td><td colspan="2">${e(ev.status === "pending" ? "PENDING — " : "ALERT — ")}${e(ev.headline ?? ev.trigger)}</td><td class="digest">${e(ev.digest ?? "—")}</td><td>${e(ev.trigger ?? "alert")}</td></tr>`,
      );
    }
  }
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>LaunchGuard Pro timeline — ${e(timeline.mint)}</title>
<style>
body{font-family:system-ui,sans-serif;margin:2rem;color:#111;background:#fff}
table{border-collapse:collapse;width:100%}
td,th{border:1px solid #ccc;padding:.4rem .6rem;text-align:left;vertical-align:top}
.digest{font-family:ui-monospace,monospace;font-size:.8em;word-break:break-all}
tr.gap td{background:#fff3cd;text-align:center;font-style:italic}
tr.alert td{background:#fdecea}
tr.err td{background:#f3f3f3;color:#555}
</style>
</head>
<body>
<h1>Risk timeline — ${e(timeline.mint)}</h1>
<p>${e(timeline.report_count)} report observation(s), ${e(timeline.error_count)} error(s), ${e(timeline.gaps.length)} gap(s), ${e(timeline.alerts.filter((a) => a.status === "fired").length)} alert(s). Cluster: ${e(timeline.cluster)}. Generated ${e(timeline.generated_at)}.</p>
<table>
<tr><th>Time</th><th>Score</th><th>Band</th><th>Report digest</th><th>Kind</th></tr>
${rows.join("\n")}
</table>
<p>Gap rule: an interval is drawn as a gap when it exceeds ${e(timeline.gap_rule.multiple)}× the median observation interval (${e(timeline.gap_rule.median_interval_ms ?? "n/a")} ms). Gaps are shown as gaps — no values are interpolated or smoothed.</p>
</body>
</html>
`;
}
