import { Injectable } from '@nestjs/common';
import {
  AnswerInput,
  BandCode,
  CombinedLensSummary,
  DOMAIN_ORDER,
  DiscrepancyAnalysis,
  DomainCode,
  ElevationShiftEntry,
  InstrumentFormat,
  InstrumentSeed,
  LanguageCode,
  LensProfile,
  LensProfileOptions,
  LensSource,
  LocalizedText,
  NepStage,
  PatternFlagEntry,
  ProfileCorrelationEntry,
  RespondentRole,
  ResponseCode,
  ScoringResult,
  SharedStatementsResponse,
  TrajectoryLensResult,
  WeightedCombinedSummary,
} from './types/instrument';
import { validateStudentId } from './project-o.service';
import { pointsForCode } from './scoring.service';

/**
 * LensProfileService: multi-view Lens profile builder, shared statement list (Tech Spec §6.6),
 * Trajectory adapter, and UTF-8 BOM CSV export (Tech Spec §9.5).
 * Owners: AB (Data & Exchange) & SRS (Comparison / Validity).
 */

export function scoringResultToLensSource(params: {
  role: RespondentRole;
  observerCode: string;
  completed: string;
  format: InstrumentFormat;
  nepStage: NepStage;
  language: LanguageCode;
  scoring: ScoringResult;
}): LensSource {
  const { role, observerCode, completed, format, nepStage, language, scoring } = params;
  const scores = {} as Record<DomainCode, number>;
  const pct = {} as Record<DomainCode, number>;
  const bands = {} as Record<DomainCode, BandCode>;
  const avgCodes = {} as Record<DomainCode, number>;
  const observabilityPct = {} as Record<DomainCode, number>;

  for (const d of scoring.domains) {
    scores[d.code] = d.points;
    pct[d.code] = d.pct;
    bands[d.code] = d.band ?? 'RED';
    observabilityPct[d.code] = d.observabilityPct;
    if (d.avgCode !== null) {
      avgCodes[d.code] = d.avgCode;
    }
  }

  return {
    role,
    observerCode,
    completed,
    instrument: scoring.instrument,
    format,
    nepStage,
    language,
    maxPoints: scoring.maxPointsPerDomain,
    scores,
    pct,
    bands,
    top3: scoring.top3,
    avgCodes,
    observabilityPct,
    qualityFlags: scoring.qualityFlags,
  };
}

function pearsonCorrelation(xs: readonly number[], ys: readonly number[]): number | null {
  const n = xs.length;
  if (n === 0 || ys.length !== n) return null;
  const meanX = xs.reduce((a, b) => a + b, 0) / n;
  const meanY = ys.reduce((a, b) => a + b, 0) / n;
  let num = 0;
  let denX = 0;
  let denY = 0;
  for (let i = 0; i < n; i++) {
    const dx = xs[i] - meanX;
    const dy = ys[i] - meanY;
    num += dx * dy;
    denX += dx * dx;
    denY += dy * dy;
  }
  const denom = Math.sqrt(denX * denY);
  if (denom === 0) return null;
  const r = Math.max(-1, Math.min(1, num / denom));
  return Math.round(r * 1000) / 1000;
}

function computeWeightedSummary(
  roleSources: readonly LensSource[],
  options: LensProfileOptions
): WeightedCombinedSummary {
  const roleWeights = options.roleWeights ?? {};
  const minObservabilityWeight = options.minObservabilityWeight ?? 0.25;
  const straightLineWeightMultiplier = options.straightLineWeightMultiplier ?? 0.5;

  const pct = {} as Record<DomainCode, number>;
  const effectiveWeights = {} as Record<DomainCode, Record<string, number>>;

  for (const d of DOMAIN_ORDER) {
    const rawWeights = roleSources.map((s) => {
      const obs = Math.max(0, Math.min(100, s.observabilityPct?.[d] ?? 100)) / 100;
      const roleW = Math.max(0, roleWeights[s.role] ?? 1.0);
      const slMult = s.qualityFlags?.straightLining ? straightLineWeightMultiplier : 1.0;
      return roleW * Math.max(minObservabilityWeight, obs) * slMult;
    });

    const totalRaw = rawWeights.reduce((a, b) => a + b, 0);
    const weightsToUse = totalRaw > 0 ? rawWeights : roleSources.map(() => 1);
    const normDenom = weightsToUse.reduce((a, b) => a + b, 0);

    let weightedSum = 0;
    const domainWeightMap: Record<string, number> = {};
    roleSources.forEach((s, idx) => {
      const wNorm = weightsToUse[idx] / normDenom;
      weightedSum += wNorm * s.pct[d];
      domainWeightMap[`${s.role}:${s.observerCode}`] = Math.round(wNorm * 1000) / 1000;
    });

    pct[d] = Math.round(weightedSum);
    effectiveWeights[d] = domainWeightMap;
  }

  const sorted = DOMAIN_ORDER.slice().sort((a, b) => {
    if (pct[b] !== pct[a]) return pct[b] - pct[a];
    return DOMAIN_ORDER.indexOf(a) - DOMAIN_ORDER.indexOf(b);
  });
  const thirdCutoff = pct[sorted[Math.min(2, sorted.length - 1)]];
  const top3 = sorted.filter((d) => pct[d] >= thirdCutoff);

  return { pct, top3, effectiveWeights };
}

function computeDiscrepancyAnalysis(
  roleSources: readonly LensSource[],
  options: LensProfileOptions
): DiscrepancyAnalysis {
  const patternThreshold = options.patternMismatchPctThreshold ?? 20;
  const elevationThreshold = options.elevationShiftPctThreshold ?? 15;

  const raterKeys = roleSources.map((s) => `${s.role}:${s.observerCode}`);
  const rawMeans = roleSources.map(
    (s) => DOMAIN_ORDER.reduce((sum, d) => sum + s.pct[d], 0) / DOMAIN_ORDER.length
  );

  const raterMeans: Record<string, number> = {};
  roleSources.forEach((_, idx) => {
    raterMeans[raterKeys[idx]] = Math.round(rawMeans[idx] * 10) / 10;
  });

  if (roleSources.length < 2) {
    return {
      raterMeans,
      elevationShifts: [],
      patternFlags: [],
      profileCorrelations: [],
      classification: 'single_source',
    };
  }

  const elevationShifts: ElevationShiftEntry[] = [];
  const profileCorrelations: ProfileCorrelationEntry[] = [];

  for (let i = 0; i < roleSources.length; i++) {
    for (let j = i + 1; j < roleSources.length; j++) {
      const shiftPct = Math.round((rawMeans[j] - rawMeans[i]) * 10) / 10;
      elevationShifts.push({
        pair: [raterKeys[i], raterKeys[j]],
        shiftPct,
        flagged: Math.abs(shiftPct) >= elevationThreshold - 1e-9,
      });

      const vecA = DOMAIN_ORDER.map((d) => roleSources[i].pct[d]);
      const vecB = DOMAIN_ORDER.map((d) => roleSources[j].pct[d]);
      profileCorrelations.push({
        pair: [raterKeys[i], raterKeys[j]],
        correlation: pearsonCorrelation(vecA, vecB),
      });
    }
  }

  const patternFlags: PatternFlagEntry[] = [];
  for (const d of DOMAIN_ORDER) {
    const centered = roleSources.map((s, idx) => s.pct[d] - rawMeans[idx]);
    let maxDiff = 0;
    let pairLabels: [string, string] = [raterKeys[0], raterKeys[1]];
    for (let i = 0; i < centered.length; i++) {
      for (let j = i + 1; j < centered.length; j++) {
        const diff = Math.abs(centered[i] - centered[j]);
        if (diff > maxDiff) {
          maxDiff = diff;
          pairLabels = [raterKeys[i], raterKeys[j]];
        }
      }
    }
    const maxRounded = Math.round(maxDiff * 10) / 10;
    if (maxDiff >= patternThreshold - 1e-9) {
      patternFlags.push({
        domain: d,
        maxCenteredDiffPct: maxRounded,
        detail: `${d}: centered profile difference of ${maxRounded}% between ${pairLabels[0]} and ${pairLabels[1]}`,
      });
    }
  }

  const hasElevation = elevationShifts.some((e) => e.flagged);
  const classification: DiscrepancyAnalysis['classification'] =
    patternFlags.length > 0
      ? 'contextual_divergence'
      : hasElevation
        ? 'elevation_shift_only'
        : 'convergent';

  return {
    raterMeans,
    elevationShifts,
    patternFlags,
    profileCorrelations,
    classification,
  };
}

/**
 * Deduplicates by (role, observerCode) keeping the latest `completed` date,
 * then keeps all distinct observer views in `sources` and computes `combined`
 * across the latest source per role (Build Guide §4.5 & §4.6 + Operations Triad Model).
 */
export function buildLensProfile(params: {
  studentId: string;
  profileDate: string;
  sources: readonly LensSource[];
  mismatchPointThreshold?: number;
  options?: LensProfileOptions;
}): LensProfile {
  const { studentId, profileDate, sources, mismatchPointThreshold, options = {} } = params;
  const effectiveMismatchThreshold =
    options.mismatchPointThreshold ?? mismatchPointThreshold ?? 12;
  const idCheck = validateStudentId(studentId);
  if (!idCheck.ok) {
    throw new Error(`Invalid studentId ${studentId}: ${idCheck.errors.join('; ')}`);
  }

  // Keep latest completed assessment per (role, observerCode)
  const byObserver = new Map<string, LensSource>();
  for (const src of sources) {
    const key = `${src.role}::${src.observerCode}`;
    const existing = byObserver.get(key);
    if (!existing || src.completed > existing.completed) {
      byObserver.set(key, src);
    }
  }
  const dedupedSources = Array.from(byObserver.values());

  if (dedupedSources.length === 0) {
    return { studentId, profileDate, sources: [], combined: null };
  }

  // Latest source per role for combined calculation
  const latestByRole = new Map<RespondentRole, LensSource>();
  for (const src of dedupedSources) {
    const existing = latestByRole.get(src.role);
    if (!existing || src.completed > existing.completed) {
      latestByRole.set(src.role, src);
    }
  }
  const roleSources = Array.from(latestByRole.values());

  const combinedPoints = {} as Record<DomainCode, number>;
  const combinedPct = {} as Record<DomainCode, number>;

  for (const d of DOMAIN_ORDER) {
    const meanPts =
      roleSources.reduce((sum, s) => sum + s.scores[d], 0) / roleSources.length;
    const meanPct =
      roleSources.reduce((sum, s) => sum + s.pct[d], 0) / roleSources.length;
    combinedPoints[d] = Math.round(meanPts * 10) / 10;
    combinedPct[d] = Math.round(meanPct);
  }

  const sortedDomains = DOMAIN_ORDER.slice().sort((a, b) => {
    if (combinedPoints[b] !== combinedPoints[a]) {
      return combinedPoints[b] - combinedPoints[a];
    }
    return DOMAIN_ORDER.indexOf(a) - DOMAIN_ORDER.indexOf(b);
  });
  const thirdCutoff = combinedPoints[sortedDomains[Math.min(2, sortedDomains.length - 1)]];
  const combinedTop3 = sortedDomains.filter((d) => combinedPoints[d] >= thirdCutoff);

  const flags: string[] = [];
  let scoreMismatchCount = 0;

  if (roleSources.length >= 2) {
    for (const d of DOMAIN_ORDER) {
      const vals = roleSources.map((s) => s.scores[d]);
      const diff = Math.max(...vals) - Math.min(...vals);
      const inTop3Count = roleSources.filter((s) => s.top3.includes(d)).length;
      const top3Disagree = inTop3Count > 0 && inTop3Count < roleSources.length;

      if (diff >= effectiveMismatchThreshold) {
        scoreMismatchCount += 1;
        const breakdown = roleSources
          .map((s) => `${s.role.toLowerCase()} ${s.pct[d]}% (${s.scores[d]}/${s.maxPoints})`)
          .join(', ');
        flags.push(`${d}: ${breakdown}`);
      } else if (top3Disagree) {
        flags.push(`${d}: in Top 3 for some views only`);
      }
    }
  }

  // Agreement rule (Build Guide §4.5):
  // high when every pair shares >= 2 of Top 3 and nothing is flagged on score;
  // low when any pair shares <= 1 of Top 3; otherwise medium.
  let agreement: 'high' | 'medium' | 'low' = 'high';
  if (roleSources.length >= 2) {
    let minShared = Infinity;
    for (let i = 0; i < roleSources.length; i++) {
      for (let j = i + 1; j < roleSources.length; j++) {
        const setA = new Set(roleSources[i].top3);
        const shared = roleSources[j].top3.filter((d) => setA.has(d)).length;
        if (shared < minShared) minShared = shared;
      }
    }
    if (minShared <= 1) {
      agreement = 'low';
    } else if (minShared >= 2 && scoreMismatchCount === 0) {
      agreement = 'high';
    } else {
      agreement = 'medium';
    }
  }

  const weighted = computeWeightedSummary(roleSources, options);
  const discrepancyAnalysis = computeDiscrepancyAnalysis(roleSources, options);

  const combined: CombinedLensSummary = {
    points: combinedPoints,
    pct: combinedPct,
    top3: combinedTop3,
    agreement,
    flags,
    weighted,
    discrepancyAnalysis,
  };

  return {
    studentId,
    profileDate,
    sources: dedupedSources,
    combined,
  };
}

/**
 * Implements Tech Spec §6.6 GET /api/v1/instruments/:code/statements.
 */
export function getSharedStatements(
  seed: InstrumentSeed,
  query: {
    set?: 'full' | 'session';
    stage?: NepStage;
    lang?: LanguageCode;
    shades?: string[];
  } = {}
): SharedStatementsResponse {
  const set = query.set ?? 'full';
  const sessionKeys = new Set(seed.sessionSet?.itemKeys ?? []);

  let filtered = seed.items.slice().sort((a, b) => a.displayOrder - b.displayOrder);
  if (set === 'session') {
    filtered = filtered.filter((it) => it.inSessionSet === true || sessionKeys.has(it.itemKey));
  }
  if (query.stage) {
    filtered = filtered.filter((it) => !it.stages || it.stages.includes(query.stage!));
  }

  const statements = filtered.map((it) => {
    const fullText: LocalizedText =
      typeof it.text === 'string' ? { en: it.text } : it.text;
    const text: LocalizedText = query.lang
      ? {
          en: fullText.en,
          ...(query.lang !== 'en' && fullText[query.lang]
            ? { [query.lang]: fullText[query.lang] }
            : {}),
        }
      : fullText;

    return {
      itemKey: it.itemKey,
      domainCode: it.domainCode,
      ebaAnchor: it.ebaAnchor ?? null,
      displayOrder: it.displayOrder,
      text,
      stages: it.stages ?? seed.instrument.stages,
      format: it.format ?? seed.instrument.format,
      inSessionSet: Boolean(it.inSessionSet || sessionKeys.has(it.itemKey)),
    };
  });

  let shadeNotes = seed.shadeNotes?.notes ?? [];
  if (query.shades && query.shades.length > 0) {
    const shadeSet = new Set(query.shades);
    shadeNotes = shadeNotes.filter((n) => shadeSet.has(n.shade));
  }

  return {
    instrument: `${seed.instrument.code}@${seed.instrument.version}`,
    set,
    statements,
    shadeNotes,
  };
}

/**
 * Converts a LensSource into the exact payload consumed by Trajectory_Reference_Model.js `seedFromLensResult`.
 */
export function toTrajectoryLensResult(
  source: LensSource,
  studentCode: string
): TrajectoryLensResult {
  return {
    code: studentCode,
    date: source.completed,
    instrumentVersion: source.instrument,
    nepStage: source.nepStage,
    format: source.format.toLowerCase(),
    respondent: source.role.toLowerCase(),
    max: source.maxPoints,
    scores: { ...source.scores },
  };
}

function csvQuote(val: unknown): string {
  return `"${String(val ?? '').replace(/"/g, '""')}"`;
}

/**
 * Generates UTF-8 with BOM CSV matching Lens_Questionnaire_Prototype.html & Tech Spec §9.5.
 */
export function exportAssessmentCsv(params: {
  studentId: string;
  school: string;
  date: string;
  observerCode: string;
  role: RespondentRole;
  language: LanguageCode;
  nepStage: NepStage;
  format: InstrumentFormat;
  seed: InstrumentSeed;
  answers: AnswerInput;
  result: ScoringResult;
}): string {
  const {
    studentId,
    school,
    date,
    observerCode,
    role,
    language,
    nepStage,
    format,
    seed,
    answers,
    result,
  } = params;

  const domainNames = new Map(seed.domains.map((d) => [d.code, d.name.en]));
  const scaleMap = new Map(seed.responseScale.map((s) => [s.code, s.label.en]));
  const bandLabels = new Map(seed.bands.map((b) => [b.code, b.code.replace('_', ' ')]));

  const rows: Array<Array<string | number>> = [
    ['Student ID', studentId],
    ['School', school],
    ['Date', date],
    ['Observer code', observerCode],
    ['Role (respondent)', role],
    ['Language used', language],
    ['Instrument', result.instrument],
    ['Format', format],
    ['NEP stage', nepStage],
    [],
    [
      'Intelligence',
      'Points',
      'Maximum',
      'Percent',
      'Average response code (1-5)',
      'EBA band',
      'In Top 3',
    ],
  ];

  // Summary in fixed DOMAIN_ORDER to match prototype CSV
  const byCode = new Map(result.domains.map((d) => [d.code, d]));
  for (const code of DOMAIN_ORDER) {
    const d = byCode.get(code)!;
    rows.push([
      domainNames.get(code) ?? code,
      d.points,
      d.maxPoints,
      d.pct,
      d.avgCode !== null ? d.avgCode.toFixed(2) : '',
      d.band ? (bandLabels.get(d.band) ?? d.band) : '',
      d.inTop3 ? 'Yes' : '',
    ]);
  }

  rows.push([], ['Form #', 'Intelligence', 'EBA anchor', 'Statement (English)', 'Response', 'Points']);

  // Normalize answer lookup by itemKey and displayOrder
  const ansMap = new Map<string, ResponseCode>();
  const byOrder = new Map(seed.items.map((it) => [it.displayOrder, it]));
  if (Array.isArray(answers)) {
    for (const a of answers) {
      const k = a.itemKey ?? (a.displayOrder !== undefined ? byOrder.get(a.displayOrder)?.itemKey : undefined);
      if (k && a.responseCode) ansMap.set(k, a.responseCode as ResponseCode);
    }
  } else {
    for (const [k, v] of Object.entries(answers)) {
      if (v === null || v === undefined) continue;
      if (ansMap.has(k) || seed.items.some((it) => it.itemKey === k)) {
        ansMap.set(k, v as ResponseCode);
      } else {
        const ord = Number(k);
        const it = byOrder.get(ord);
        if (it) ansMap.set(it.itemKey, v as ResponseCode);
      }
    }
  }

  const orderedItems = seed.items.slice().sort((a, b) => a.displayOrder - b.displayOrder);
  for (const item of orderedItems) {
    const code = ansMap.get(item.itemKey);
    const enText = typeof item.text === 'string' ? item.text : item.text.en;
    rows.push([
      item.displayOrder,
      domainNames.get(item.domainCode) ?? item.domainCode,
      item.ebaAnchor ?? '',
      enText,
      code ? (scaleMap.get(code) ?? String(code)) : '',
      code ? pointsForCode(code) : '',
    ]);
  }

  const csvBody = rows.map((r) => r.map(csvQuote).join(',')).join('\r\n');
  return `\uFEFF${csvBody}`;
}

@Injectable()
export class LensProfileService {
  scoringResultToLensSource = scoringResultToLensSource;
  buildLensProfile = buildLensProfile;
  getSharedStatements = getSharedStatements;
  toTrajectoryLensResult = toTrajectoryLensResult;
  exportAssessmentCsv = exportAssessmentCsv;
}
