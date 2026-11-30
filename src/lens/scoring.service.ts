import { Injectable } from '@nestjs/common';
import {
  AnswerInput,
  BandCode,
  BandDefinition,
  DOMAIN_ORDER,
  DomainCode,
  DomainScoreResult,
  InstrumentDefinition,
  InstrumentItem,
  QualityFlags,
  ResponseCode,
  ScoringOptions,
  ScoringResult,
} from './types/instrument';

/**
 * Pure server-side ScoringService for Project A (Lens) — drop-in for aadhya-server AssessmentsModule.
 * Zero database dependencies; never hardcodes 64 items, 8 per domain, or max = 40.
 * Owners: SRS (Scoring & Validity) & AB (TypeScript Engine).
 */

export const DEFAULT_BANDS: readonly BandDefinition[] = [
  {
    code: 'GREEN',
    minAvgCode: 1,
    maxAvgCode: 2,
    inclusiveMax: true,
    label: 'Strong',
    guidance: 'Dominant in EBA settings. Prioritise for pathway planning.',
  },
  {
    code: 'YELLOW',
    minAvgCode: 2,
    maxAvgCode: 3,
    inclusiveMax: true,
    label: 'Emerging',
    guidance: 'Emerging strength. Support with EBA activities; re-assess in 6 months.',
  },
  {
    code: 'LIGHT_RED',
    minAvgCode: 3,
    maxAvgCode: 4,
    inclusiveMax: true,
    label: 'Limited',
    guidance: 'Little seen so far. Try other settings or allow more time.',
  },
  {
    code: 'RED',
    minAvgCode: 4,
    maxAvgCode: 5,
    inclusiveMax: true,
    label: 'Not yet dominant',
    guidance: 'Not a leading area for now. Not a deficit; re-assess later.',
  },
];

export class IncompleteAssessmentError extends Error {
  public readonly statusCode = 422;
  public readonly code = 'INCOMPLETE';
  public readonly missingDisplayOrders: number[];

  constructor(missingDisplayOrders: number[]) {
    super(`Assessment is incomplete; missing displayOrders: ${missingDisplayOrders.join(', ')}`);
    this.name = 'IncompleteAssessmentError';
    this.missingDisplayOrders = missingDisplayOrders;
  }
}

/**
 * Rule ZERO_FLOOR_V1: 1->5, 2->4, 3->3, 4->2, 5->0.
 * Matches URF Google Sheet `=IF(code=5, 0, 6-code)`.
 */
export function pointsForCode(code: number): number {
  if (!Number.isInteger(code) || code < 1 || code > 5) {
    throw new RangeError(`Invalid responseCode ${code}; expected integer 1..5`);
  }
  return code === 5 ? 0 : 6 - code;
}

/**
 * Maps an average response code (1.000..5.000) to its EBA band with 1e-9 tolerance (Tech Spec §6.3).
 */
export function bandForAvgCode(
  avgCode: number,
  bands: readonly BandDefinition[] = DEFAULT_BANDS
): BandCode {
  for (const band of bands) {
    if (avgCode <= band.maxAvgCode + 1e-9) {
      return band.code;
    }
  }
  return bands[bands.length - 1].code;
}

function normalizeAnswerMap(
  items: readonly InstrumentItem[],
  answers: AnswerInput
): Map<string, ResponseCode | null> {
  const byDisplayOrder = new Map<number, InstrumentItem>();
  const byItemKey = new Map<string, InstrumentItem>();
  for (const item of items) {
    byDisplayOrder.set(item.displayOrder, item);
    byItemKey.set(item.itemKey, item);
  }

  const out = new Map<string, ResponseCode | null>();

  const recordAnswer = (key: string, val: unknown) => {
    if (val === null || val === undefined) return;
    const num = Number(val);
    if (!Number.isInteger(num) || num < 1 || num > 5) {
      throw new RangeError(`Invalid responseCode ${val} for ${key}; expected integer 1..5`);
    }
    out.set(key, num as ResponseCode);
  };

  if (Array.isArray(answers)) {
    for (const entry of answers) {
      if (entry.itemKey && byItemKey.has(entry.itemKey)) {
        recordAnswer(entry.itemKey, entry.responseCode);
      } else if (entry.displayOrder !== undefined && byDisplayOrder.has(entry.displayOrder)) {
        const item = byDisplayOrder.get(entry.displayOrder)!;
        recordAnswer(item.itemKey, entry.responseCode);
      }
    }
  } else {
    for (const [k, v] of Object.entries(answers)) {
      if (byItemKey.has(k)) {
        recordAnswer(k, v);
      } else {
        const ord = Number(k);
        if (Number.isInteger(ord) && byDisplayOrder.has(ord)) {
          recordAnswer(byDisplayOrder.get(ord)!.itemKey, v);
        }
      }
    }
  }

  return out;
}

export function computeQualityFlags(
  answeredCodes: ResponseCode[],
  missingDisplayOrders: number[],
  straightLineThresholdPct = 90,
  rankedDomains: readonly DomainScoreResult[] = []
): QualityFlags {
  const skippedCount = missingDisplayOrders.length;
  const inDomainOrder = (pred: (d: DomainScoreResult) => boolean): DomainCode[] => {
    const set = new Set(rankedDomains.filter(pred).map((d) => d.code));
    return DOMAIN_ORDER.filter((c) => set.has(c));
  };

  const totalAnswered = rankedDomains.reduce((s, d) => s + d.answeredCount, 0);
  const totalUnsure = rankedDomains.reduce((s, d) => s + d.unsureCount, 0);
  const overallObservabilityPct =
    totalAnswered > 0 ? Math.round(((totalAnswered - totalUnsure) / totalAnswered) * 100) : 0;

  const lowObservabilityDomains = inDomainOrder((d) => d.lowObservability);
  const highSpreadDomains = inDomainOrder((d) => d.highContextualSpecificity);
  const nearTop3Domains = inDomainOrder((d) => d.nearTop3);
  const bandPctMismatchDomains = inDomainOrder((d) => d.bandPctMismatch);

  if (answeredCodes.length === 0) {
    return {
      straightLining: false,
      dominantCode: null,
      dominantCodePct: 0,
      allUnsure: false,
      skippedCount,
      missingDisplayOrders,
      overallObservabilityPct,
      lowObservabilityDomains,
      highSpreadDomains,
      nearTop3Domains,
      bandPctMismatchDomains,
    };
  }

  const counts = new Map<ResponseCode, number>();
  for (const c of answeredCodes) {
    counts.set(c, (counts.get(c) ?? 0) + 1);
  }

  let dominantCode: ResponseCode = answeredCodes[0];
  let maxCount = 0;
  for (const [code, count] of counts.entries()) {
    if (count > maxCount) {
      maxCount = count;
      dominantCode = code;
    }
  }

  const dominantCodePct = Math.round((maxCount / answeredCodes.length) * 1000) / 10;
  const straightLining = dominantCodePct >= straightLineThresholdPct;
  const allUnsure = dominantCode === 3 && maxCount === answeredCodes.length;

  return {
    straightLining,
    dominantCode,
    dominantCodePct,
    allUnsure,
    skippedCount,
    missingDisplayOrders,
    overallObservabilityPct,
    lowObservabilityDomains,
    highSpreadDomains,
    nearTop3Domains,
    bandPctMismatchDomains,
  };
}

/**
 * Scores a completed (or optionally skipped-item) assessment against instrument items.
 */
export function scoreAssessment(params: {
  instrument: Pick<InstrumentDefinition, 'code' | 'version' | 'maxPointsPerDomain'>;
  items: readonly InstrumentItem[];
  answers: AnswerInput;
  bands?: readonly BandDefinition[];
  options?: ScoringOptions;
}): ScoringResult {
  const { instrument, items, answers, bands = DEFAULT_BANDS, options = {} } = params;
  const allowSkippedItems = options.allowSkippedItems ?? false;
  const straightLineThresholdPct = options.straightLineThresholdPct ?? 90;
  const scoringRuleVersion = options.scoringRuleVersion ?? 'ZERO_FLOOR_V1';
  const lowObservabilityUnsureRatio = options.lowObservabilityUnsureRatio ?? 0.5;
  const highSpreadStdDevThreshold = options.highSpreadStdDevThreshold ?? 1.5;
  const nearTop3PctMargin = options.nearTop3PctMargin ?? 5;
  const maxPointPerItem = 5; // Highest point value on ZERO_FLOOR_V1

  const answerMap = normalizeAnswerMap(items, answers);
  const missingDisplayOrders: number[] = [];
  const answeredCodes: ResponseCode[] = [];

  for (const item of items) {
    const code = answerMap.get(item.itemKey);
    if (code === undefined || code === null) {
      missingDisplayOrders.push(item.displayOrder);
    } else {
      answeredCodes.push(code);
    }
  }
  missingDisplayOrders.sort((a, b) => a - b);

  if (!allowSkippedItems && missingDisplayOrders.length > 0) {
    throw new IncompleteAssessmentError(missingDisplayOrders);
  }

  const domainBuckets = new Map<DomainCode, InstrumentItem[]>();
  for (const d of DOMAIN_ORDER) {
    domainBuckets.set(d, []);
  }
  for (const item of items) {
    domainBuckets.get(item.domainCode)?.push(item);
  }

  const rawResults: Array<Omit<DomainScoreResult, 'rank' | 'inTop3' | 'nearTop3'>> = [];

  for (const code of DOMAIN_ORDER) {
    const domainItems = domainBuckets.get(code) ?? [];
    let pts = 0;
    let codeSum = 0;
    let answeredCount = 0;
    let unsureCount = 0;
    const domainCodes: number[] = [];

    for (const item of domainItems) {
      const resp = answerMap.get(item.itemKey);
      if (resp !== undefined && resp !== null) {
        pts += pointsForCode(resp);
        codeSum += resp;
        answeredCount += 1;
        if (resp === 3) unsureCount += 1;
        domainCodes.push(resp);
      }
    }

    const domainMax =
      allowSkippedItems
        ? answeredCount * maxPointPerItem
        : domainItems.length > 0
          ? domainItems.length * maxPointPerItem
          : instrument.maxPointsPerDomain;

    const rawAvg = answeredCount > 0 ? codeSum / answeredCount : null;
    const avgCode = rawAvg !== null ? Math.round(rawAvg * 1000) / 1000 : null;
    const band = avgCode !== null ? bandForAvgCode(avgCode, bands) : null;
    const pct = domainMax > 0 ? Math.round((pts / domainMax) * 100) : 0;

    const observabilityPct =
      answeredCount > 0 ? Math.round(((answeredCount - unsureCount) / answeredCount) * 100) : 0;
    const lowObservability =
      answeredCount > 0 && unsureCount / answeredCount >= lowObservabilityUnsureRatio - 1e-9;

    let codeStdDev: number | null = null;
    if (rawAvg !== null && answeredCount > 0) {
      const variance =
        domainCodes.reduce((acc, c) => acc + Math.pow(c - rawAvg, 2), 0) / answeredCount;
      codeStdDev = Math.round(Math.sqrt(variance) * 1000) / 1000;
    }
    const highContextualSpecificity =
      codeStdDev !== null && codeStdDev >= highSpreadStdDevThreshold - 1e-9;

    const bandPctMismatch =
      band !== null && ((pct >= 70 && band !== 'GREEN') || (pct < 70 && band === 'GREEN'));

    rawResults.push({
      code,
      points: pts,
      maxPoints: domainMax,
      pct,
      avgCode,
      band,
      answeredCount,
      totalItems: domainItems.length,
      unsureCount,
      observabilityPct,
      lowObservability,
      codeStdDev,
      highContextualSpecificity,
      bandPctMismatch,
    });
  }

  // Sort by points descending, then fixed DOMAIN_ORDER for stability (Tech Spec §6.2)
  const sorted = rawResults.slice().sort((a, b) => {
    if (b.points !== a.points) return b.points - a.points;
    return DOMAIN_ORDER.indexOf(a.code) - DOMAIN_ORDER.indexOf(b.code);
  });

  // Competition ranking (1, 2, 2, 4) and Top 3 cutoff (includes all ties for 3rd place)
  const thirdPlace = sorted[Math.min(2, sorted.length - 1)];
  const thirdPlacePoints = thirdPlace.points;
  const thirdPlacePct = thirdPlace.pct;
  let currentRank = 1;
  const ranked: DomainScoreResult[] = sorted.map((entry, idx) => {
    if (idx > 0 && entry.points < sorted[idx - 1].points) {
      currentRank = idx + 1;
    }
    const inTop3 = entry.points >= thirdPlacePoints;
    const nearTop3 = !inTop3 && thirdPlacePct - entry.pct <= nearTop3PctMargin;
    return {
      ...entry,
      rank: currentRank,
      inTop3,
      nearTop3,
    };
  });

  const top3 = ranked.filter((d) => d.inTop3).map((d) => d.code);
  const top3Tie = top3.length > 3;

  return {
    instrument: `${instrument.code}@${instrument.version}`,
    scoringRuleVersion,
    maxPointsPerDomain: instrument.maxPointsPerDomain,
    domains: ranked,
    top3,
    top3Tie,
    qualityFlags: computeQualityFlags(
      answeredCodes,
      missingDisplayOrders,
      straightLineThresholdPct,
      ranked
    ),
  };
}

/**
 * Summary-level domain percentage helper for future instruments with arbitrary maxPoints (e.g. 14 of 20 -> 70%).
 */
export function scoreDomainSummary(points: number, maxPoints: number): {
  points: number;
  maxPoints: number;
  pct: number;
} {
  if (maxPoints <= 0) {
    throw new RangeError(`maxPoints must be positive; got ${maxPoints}`);
  }
  return {
    points,
    maxPoints,
    pct: Math.round((points / maxPoints) * 100),
  };
}

@Injectable()
export class LensScoringService {
  scoreAssessment = scoreAssessment;
  pointsForCode = pointsForCode;
  bandForAvgCode = bandForAvgCode;
  scoreDomainSummary = scoreDomainSummary;
}
