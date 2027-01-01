import { INTELLIGENCE_KEYS, type IntelligenceKey } from '../constants/intelligence.constants';
import type { Response } from '../entities/response.entity';
import { getBand, isReCheckDue, recompute } from './evidence-step';
import {
  isPhysicalResponse,
  resolveIntelligenceKeyForResponse,
  toRecomputeEvent,
} from './scoring-recompute.service';
import type { RecomputeEvent, RespondentRole, ScoringBand, ScoringSettings } from './types';

/** One person's Lens answers about one student, scored on their own from the start score. */
export interface LensView {
  respondentRole: RespondentRole;
  score: number | null;
  band: ScoringBand;
  clearCount12m: number;
  lastEvidenceAt: string | null;
}

export interface LensViewSummary {
  views: LensView[];
  /**
   * Plain average of the views that have a band. When none has, null, or the score after a change
   * by hand; the band stays UNDER_RESEARCH, so only URF_ADMIN sees that number.
   */
  average: number | null;
  band: ScoringBand;
  /** True when two views with a band are at least the difference limit apart. */
  viewsDiffer: boolean;
  clearCount12m: number;
  lastEvidenceAt: string | null;
  reCheckDue: boolean;
}

const VIEW_ROLES: ReadonlyArray<RespondentRole> = ['TEACHER', 'PARENT', 'STUDENT', 'FACILITATOR'];

function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

const mean = (values: number[]) => values.reduce((sum, value) => sum + value, 0) / values.length;

function buildView(
  role: RespondentRole,
  answers: ReadonlyArray<{ observerId: string | null; event: RecomputeEvent }>,
  overrides: RecomputeEvent[],
  settings: ScoringSettings,
  now: Date,
): { view: LensView; exact: number } {
  // Two teachers may have answered: keep only the person who answered last
  const time = (event: RecomputeEvent) => new Date(event.occurredAt ?? event.visitDate).getTime();
  const latest = answers.reduce((a, b) => (time(b.event) >= time(a.event) ? b : a));
  const own = answers.filter((a) => a.observerId === latest.observerId).map((a) => a.event);

  const result = recompute([...own, ...overrides], { settings, now });
  // The band comes from the exact score: 69.95 shows as 70.0 but is not green
  return {
    exact: result.score,
    view: {
      respondentRole: role,
      score: round1(result.score),
      band: getBand(result.score, result.clearCount12m, settings),
      clearCount12m: result.clearCount12m,
      lastEvidenceAt: result.lastEvidenceAt?.toISOString() ?? null,
    },
  };
}

/**
 * Score each respondent's Lens answers separately for every intelligence.
 * An applied override resets every view, so an admin's change stays visible.
 */
export function buildLensViews(
  responses: ReadonlyArray<Response>,
  settings: ScoringSettings,
  differenceLimit: number,
  now: Date = new Date(),
): Record<IntelligenceKey, LensViewSummary> {
  const result = {} as Record<IntelligenceKey, LensViewSummary>;

  for (const key of INTELLIGENCE_KEYS) {
    const overrides: RecomputeEvent[] = [];
    const answersByRole = new Map<
      string,
      Array<{ observerId: string | null; event: RecomputeEvent }>
    >();

    for (const response of responses) {
      if (isPhysicalResponse(response) || resolveIntelligenceKeyForResponse(response) !== key) {
        continue;
      }
      const event = toRecomputeEvent(response, settings);
      if (event?.kind === 'OVERRIDE') {
        overrides.push(event);
      } else if (event?.source === 'LENS' && response.respondentRole) {
        const answers = answersByRole.get(response.respondentRole) ?? [];
        answers.push({ observerId: response.observerId ?? null, event });
        answersByRole.set(response.respondentRole, answers);
      }
    }

    const scored = VIEW_ROLES.filter((role) => answersByRole.has(role)).map((role) =>
      buildView(role, answersByRole.get(role)!, overrides, settings, now),
    );
    const views = scored.map(({ view }) => view);
    const ready = scored.filter(({ view }) => view.band !== 'UNDER_RESEARCH');
    let exactScores = ready.map(({ exact }) => exact);
    if (!ready.length && overrides.length) {
      exactScores = scored.length
        ? scored.map(({ exact }) => exact)
        : [recompute(overrides, { settings, now }).score];
    }
    const shown = exactScores.map(round1);
    const lastEvidenceAt = views.reduce<string | null>(
      (last, view) =>
        view.lastEvidenceAt && (!last || view.lastEvidenceAt > last) ? view.lastEvidenceAt : last,
      null,
    );

    result[key] = {
      views,
      average: shown.length ? round1(mean(shown)) : null,
      band:
        ready.length === 0
          ? 'UNDER_RESEARCH'
          : getBand(mean(exactScores), settings.minClearForBand, settings),
      viewsDiffer:
        ready.length > 1 && round1(Math.max(...shown) - Math.min(...shown)) >= differenceLimit,
      clearCount12m: views.reduce((sum, view) => sum + view.clearCount12m, 0),
      lastEvidenceAt,
      reCheckDue: isReCheckDue(lastEvidenceAt, now, settings),
    };
  }

  return result;
}
