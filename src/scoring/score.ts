import { QUALITY_ORDER, type City, type Knowledge, type Metric, type Quality } from "../model/types.ts";

/** One preference per metric. `ideal` is required for `kind: ideal` metrics. */
export interface Preference {
  metric: string;
  weight: number;
  ideal?: number;
  /** Directional metrics: percentile that counts as "enough" for this answer (overrides the model default). */
  target?: number;
  /** Set by shareCorrelatedWeights: the answer's own weight before sharing. */
  answerWeight?: number;
}

export interface AxisScore {
  metric: string;
  /** Weight actually used, after sharing with correlated answers. */
  weight: number;
  /** Weight from the answer (0 / 1 / 2) before sharing. */
  answerWeight?: number;
  value: number | null;
  ideal?: number;
  fit: number | null;
}

export interface CityResult {
  cityId: string;
  total: number;
  coverage: number;
  /** Total if every missing weighted axis had fit 0 / fit 1. Equal to `total` when nothing is missing. No imputation. */
  bounds: [number, number];
  /** Same average without the "enough" cap: breaks ties among cities that all reach the targets. */
  uncapped: number;
  quality: Quality;
  axes: AxisScore[];
}

export interface Ranking {
  ranked: CityResult[];
  insufficient: CityResult[];
}

/**
 * How a directional metric value becomes 0–1 (reversed for lower_better):
 * - `cdf`: percentile within a reference distribution (piecewise-linear between quantiles, mid-rank on ties). Default.
 * - `range`: linear between `lo` and `hi`, clamped (validation alternative).
 * Values are in transformed space (log10 where the metric says so).
 */
export type Scale = { type: "cdf"; levels: number[]; quantiles: number[] } | { type: "range"; lo: number; hi: number };
export type Scales = Map<string, Scale>;

export interface RankOptions {
  /** Override the directional scales (validation: normalisation sensitivity). */
  scales?: Scales;
  /** Override the coverage threshold (validation: missing-data handling). */
  minCoverage?: number;
  /** Override the redundancy threshold (validation); a value above 1 disables weight sharing. */
  redundancyThreshold?: number;
  /** Override the model's directional "enough" percentiles by weight (validation); `{}` = more is always better. */
  directionalTargets?: Record<string, number>;
}

const qualityRank = (q: Quality) => QUALITY_ORDER.indexOf(q as (typeof QUALITY_ORDER)[number]);

const t = (m: Metric, v: number) => (m.transform === "log10" ? Math.log10(v) : v);

export function quantile(sorted: number[], q: number): number {
  const pos = (sorted.length - 1) * q;
  const i = Math.floor(pos);
  return sorted[i] + (sorted[Math.min(i + 1, sorted.length - 1)] - sorted[i]) * (pos - i);
}

/** q10–q90 robust scale for directional metrics, over the given cities (default: all) that have a value. */
export function buildScales(k: Knowledge, cities: City[] = k.cities, q: [number, number] = [0.1, 0.9]): Scales {
  const scales: Scales = new Map();
  for (const m of k.metrics) {
    if (m.kind === "ideal") continue;
    const vs = cities
      .map((c) => c.metrics[m.key]?.value)
      .filter((v): v is number => v != null)
      .map((v) => t(m, v))
      .toSorted((a, b) => a - b);
    if (vs.length) scales.set(m.key, { type: "range", lo: quantile(vs, q[0]), hi: quantile(vs, q[1]) });
  }
  return scales;
}

/** Percentile scales from the knowledge bundle's reference distribution (all urban centres >= 1M). */
export function referenceScales(k: Knowledge): Scales {
  const scales: Scales = new Map();
  for (const m of k.metrics) {
    const r = k.reference.metrics[m.key];
    if (m.kind === "ideal" || !r) continue;
    scales.set(m.key, { type: "cdf", levels: k.reference.levels, quantiles: r.quantiles.map((v) => t(m, v)) });
  }
  return scales;
}

/** Empirical CDF from quantiles: linear between quantile points; a run of equal quantiles gets its middle level. */
export function cdf(levels: number[], qs: number[], x: number): number {
  if (x < qs[0]) return 0;
  if (x > qs[qs.length - 1]) return 1;
  let first = -1;
  let last = -1;
  for (let i = 0; i < qs.length; i++) {
    if (qs[i] === x) {
      if (first === -1) first = i;
      last = i;
    }
  }
  if (first !== -1) return (levels[first] + levels[last]) / 2;
  const i = qs.findIndex((q) => q > x);
  return levels[i - 1] + ((levels[i] - levels[i - 1]) * (x - qs[i - 1])) / (qs[i] - qs[i - 1]);
}

function uncappedFit(m: Metric, value: number, ideal: number | undefined, scales: Scales): number {
  if (m.kind === "ideal") {
    if (ideal === undefined || m.tolerance === null) throw new Error(`ideal/tolerance missing for ${m.key}`);
    const d = (t(m, value) - t(m, ideal)) / m.tolerance;
    return Math.exp(-0.5 * d * d);
  }
  const s = scales.get(m.key);
  if (!s) throw new Error(`no scale for ${m.key}`);
  const v = t(m, value);
  const x =
    s.type === "cdf"
      ? cdf(s.levels, s.quantiles, v)
      : s.hi === s.lo
        ? 1
        : Math.min(1, Math.max(0, (v - s.lo) / (s.hi - s.lo)));
  return m.kind === "lower_better" ? 1 - x : x;
}

function applyTarget(m: Metric, uncapped: number, target: number | undefined): number {
  return target === undefined || m.kind === "ideal" ? uncapped : Math.min(1, uncapped / target);
}

/**
 * `target` (directional metrics only): the percentile that counts as "enough". At or beyond it the fit is 1,
 * below it the fit falls linearly to 0. Without it the fit is the percentile itself ("more is always better").
 */
export function fit(m: Metric, value: number, ideal: number | undefined, scales: Scales, target?: number): number {
  return applyTarget(m, uncappedFit(m, value, ideal, scales), target);
}

function scoreCity(
  metrics: Map<string, Metric>,
  c: City,
  prefs: Preference[],
  scales: Scales,
  targets: Record<string, number>,
): CityResult {
  let sum = 0;
  let sumOpen = 0;
  let used = 0;
  let all = 0;
  let quality: Quality = "observed";
  const axes = prefs.map((p): AxisScore => {
    const mv = c.metrics[p.metric];
    const value = mv?.value ?? null;
    all += p.weight;
    if (value === null || p.weight === 0) return { ...p, value, fit: null };
    const m = metrics.get(p.metric)!;
    const ideal = p.ideal;
    const target = p.target ?? targets[String(p.answerWeight ?? p.weight)];
    const uncapped = uncappedFit(m, value, ideal, scales);
    const f = applyTarget(m, uncapped, target);
    sum += p.weight * f;
    sumOpen += p.weight * uncapped;
    used += p.weight;
    if (qualityRank(mv.quality) < qualityRank(quality)) quality = mv.quality;
    return { ...p, value, fit: f };
  });
  return {
    cityId: c.id,
    total: used === 0 ? 0 : (100 * sum) / used,
    coverage: all === 0 ? 0 : used / all,
    bounds: all === 0 ? [0, 0] : [(100 * sum) / all, (100 * (sum + all - used)) / all],
    uncapped: used === 0 ? 0 : (100 * sumOpen) / used,
    quality,
    axes,
  };
}

/**
 * Correlated answers share their weight: w'_i = w_i / (1 + Σ_j |ρ_ij|) over the other weighted answers j with
 * |ρ_ij| >= threshold (ρ from the reference set). Two answers on near-duplicate metrics then count about once,
 * instead of twice. Depends only on the answers, so every city is scored with the same weights.
 */
export function shareCorrelatedWeights(
  k: Knowledge,
  prefs: Preference[],
  threshold = k.redundancyThreshold,
): Preference[] {
  const corr = k.reference.correlations ?? {};
  return prefs.map((p) => {
    if (p.weight === 0) return p;
    const shared = prefs
      .filter((q) => q !== p && q.weight > 0)
      .map((q) => Math.abs(corr[p.metric]?.[q.metric] ?? 0))
      .filter((r) => r >= threshold)
      .reduce((a, r) => a + r, 0);
    return shared === 0 ? p : { ...p, weight: p.weight / (1 + shared), answerWeight: p.answerWeight ?? p.weight };
  });
}

export function rank(k: Knowledge, prefs: Preference[], opts: RankOptions = {}): Ranking {
  const scales = opts.scales ?? referenceScales(k);
  const minCoverage = opts.minCoverage ?? k.minCoverage;
  const targets = opts.directionalTargets ?? k.directionalTargets ?? {};
  const metrics = new Map(k.metrics.map((m) => [m.key, m]));
  const shared = shareCorrelatedWeights(k, prefs, opts.redundancyThreshold);
  const results = k.cities
    .map((c) => scoreCity(metrics, c, shared, scales, targets))
    .toSorted(
      (a, b) =>
        (Math.abs(b.total - a.total) < 1e-9 ? 0 : b.total - a.total) ||
        b.uncapped - a.uncapped ||
        a.cityId.localeCompare(b.cityId),
    );
  return {
    ranked: results.filter((r) => r.coverage >= minCoverage),
    insufficient: results.filter((r) => r.coverage < minCoverage),
  };
}

/** Share of ±10% single-axis weight perturbations that keep the same #1. */
export function stability(k: Knowledge, prefs: Preference[], opts: RankOptions = {}): number {
  const scales = opts.scales ?? referenceScales(k);
  const top = rank(k, prefs, { ...opts, scales }).ranked[0]?.cityId;
  const runs = prefs
    .filter((p) => p.weight > 0)
    .flatMap((p) => [0.9, 1.1].map((f) => prefs.map((q) => (q === p ? { ...q, weight: q.weight * f } : q))));
  if (!top || runs.length === 0) return 1;
  return runs.filter((r) => rank(k, r, { ...opts, scales }).ranked[0]?.cityId === top).length / runs.length;
}

export function explain(r: CityResult): { matches: AxisScore[]; mismatches: AxisScore[] } {
  const scored = r.axes.filter((a): a is AxisScore & { fit: number } => a.fit !== null && a.weight > 0);
  return {
    matches: scored
      .filter((a) => a.fit >= 0.6)
      .toSorted((a, b) => b.weight * b.fit - a.weight * a.fit)
      .slice(0, 3),
    mismatches: scored
      .filter((a) => a.fit < 0.5)
      .toSorted((a, b) => b.weight * (1 - b.fit) - a.weight * (1 - a.fit))
      .slice(0, 2),
  };
}
