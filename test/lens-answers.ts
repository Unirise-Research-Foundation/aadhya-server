import type { IntelligenceKey } from '../src/constants/intelligence.constants';
import type { Response } from '../src/entities/response.entity';

let sequence = 0;

/** Stored Lens answers by one person about one intelligence, all given in one visit. */
export function lensAnswers(
  respondentRole: string,
  observerId: string,
  intelligence: IntelligenceKey,
  codes: number[],
  answeredAt = '2026-12-01T00:00:00.000Z',
): Response[] {
  return codes.map(
    (answerCode) =>
      ({
        id: `answer-${++sequence}`,
        visitId: `${observerId}-${answeredAt}`,
        activityId: `activity-${sequence}`,
        domain: 'intelligence',
        attribute: intelligence,
        kind: 'ANSWER',
        source: 'LENS',
        respondentRole,
        observerId,
        answerCode,
        strength: 1,
        metadata: { answeredAt },
        createdAt: new Date(answeredAt),
      }) as unknown as Response,
  );
}
