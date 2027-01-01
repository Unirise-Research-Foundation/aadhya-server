import { PHYSICAL_ATTRIBUTES, type PhysicalAttributeKey } from '../constants/physical.constants';
import type { Response } from '../entities/response.entity';
import { DEFAULT_SCORING_SETTINGS } from './constants';
import type { ScoreMetaMap } from './types';

/**
 * Each scoring method has its own physical score: LEGACY_SUM the number in `data`, EVIDENCE_STEP
 * the one in `meta[attribute].score`. So recalculating, or switching there and back, loses neither.
 */
interface PhysicalRecord {
  data: any;
  meta: ScoreMetaMap | null;
}

/** The EVIDENCE_STEP score; undefined when the new scoring has not counted this attribute yet. */
export function readNewPhysicalScore(
  record: PhysicalRecord | null | undefined,
  attribute: PhysicalAttributeKey,
): number | undefined {
  const meta = record?.meta?.[attribute];
  // Without a score in meta, an earlier version wrote the new number over the old one in data
  return meta && (meta.score ?? record?.data?.[attribute]);
}

export function readNewPhysicalScores(
  record: PhysicalRecord | null | undefined,
  start: number,
): Record<PhysicalAttributeKey, number> {
  return Object.fromEntries(
    PHYSICAL_ATTRIBUTES.map((attr) => [attr, Number(readNewPhysicalScore(record, attr) ?? start)]),
  ) as Record<PhysicalAttributeKey, number>;
}

/** Adds up the saved old-scoring answers again. Lens answers and sessions have a source. */
function sumOldAnswers(responses: Response[], attribute: PhysicalAttributeKey): number {
  return responses
    .filter((r) => r.domain === 'physical' && r.attribute === attribute && !r.source)
    .sort((a, b) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime())
    .reduce(
      (score, r) => Math.max(0, Math.min(100, score + Number(r.scoreChange ?? 0))),
      DEFAULT_SCORING_SETTINGS.start,
    );
}

/** True when an earlier version wrote a new number over an old one in this record. */
export function hasOverwrittenPhysicalScores(record: PhysicalRecord): boolean {
  return PHYSICAL_ATTRIBUTES.some(
    (attr) => record.meta?.[attr] && record.meta[attr].score === undefined,
  );
}

/** Repairs such a record: the new number moves to meta, the old one comes back from the answers. */
export function separatePhysicalScores(record: PhysicalRecord, responses: Response[]): void {
  for (const attr of PHYSICAL_ATTRIBUTES) {
    const meta = record.meta?.[attr];
    if (meta && meta.score === undefined) {
      record.meta = { ...record.meta, [attr]: { ...meta, score: record.data?.[attr] } };
      record.data = { ...record.data, [attr]: sumOldAnswers(responses, attr) };
    }
  }
}
