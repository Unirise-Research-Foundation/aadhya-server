import { Injectable, NotFoundException, UnprocessableEntityException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, Repository } from 'typeorm';
import { canSeeLensNumbers, normalizeUserRole } from '../access/access.constants';
import { filterActiveActivitiesForVersion } from '../activities/active-activities.helper';
import {
  INTELLIGENCE_KEYS,
  INTELLIGENCE_KEY_TO_LENS_DOMAIN,
  readOldScore,
  toLegacyIntelligenceKey,
  type IntelligenceKey,
  type LegacyIntelligenceKey,
  type LensDomainCode,
} from '../constants/intelligence.constants';
import {
  BANDED_PHYSICAL_ATTRIBUTES,
  PHYSICAL_ATTRIBUTES,
  type PhysicalAttributeKey,
} from '../constants/physical.constants';
import { Activity } from '../entities/activity.entity';
import { Assessment } from '../entities/assessment.entity';
import { Intelligence } from '../entities/intelligence.entity';
import { Physical } from '../entities/physical.entity';
import { Response } from '../entities/response.entity';
import {
  BAND_METADATA,
  getBand,
  isReCheckDue,
  recompute,
  type ScoringBand,
  type ScoringModel,
  type ScoringSettings,
} from '../scoring';
import { buildLensViews, type LensView } from '../scoring/lens-views';
import {
  isPhysicalResponse,
  resolvePhysicalKeyForResponse,
  toRecomputeEvent,
} from '../scoring/scoring-recompute.service';
import { SettingsService } from '../settings/settings.service';
import { LENS_ASSESSMENT_CODE } from './lens.constants';

export interface LensDomainReportEntry {
  key: IntelligenceKey;
  legacyKey: LegacyIntelligenceKey;
  domainCode: LensDomainCode;
  score: number | null;
  clearCount12m?: number;
  lastEvidenceAt?: string | null;
  band: ScoringBand | null;
  bandLabel: string | null;
  guidance: string | null;
  reCheckDue: boolean;
}

export interface LensReportResponse {
  personId: string;
  assessmentId: string;
  assessmentCode: string;
  instrumentVersion: number | null;
  scoringModel: ScoringModel;
  answeredCount?: number;
  totalActiveStatements: number;
  isComplete: boolean;
  domains: LensDomainReportEntry[];
}

export interface LensResultEntry {
  key: IntelligenceKey;
  legacyKey: LegacyIntelligenceKey;
  domainCode: LensDomainCode;
  band: ScoringBand;
  bandLabel: string;
  guidance: string;
  top3: boolean;
  reCheckDue: boolean;
  /** EVIDENCE_STEP: plain average of the views that have a band. */
  score?: number | null;
  clearCount12m?: number;
  lastEvidenceAt?: string | null;
  /** Each respondent's own score (EVIDENCE_STEP only). */
  views?: LensView[];
  /** True when two views are at least lens.viewDifferenceLimit apart. */
  viewsDiffer?: boolean;
}

interface LensScoreEntry {
  key: IntelligenceKey;
  legacyKey: LegacyIntelligenceKey;
  domainCode: LensDomainCode;
  score: number | null;
  band: ScoringBand;
  clearCount12m: number;
  lastEvidenceAt: string | null;
  reCheckDue: boolean;
  views?: LensView[];
  viewsDiffer?: boolean;
}

export interface LensResultsResponse {
  personId: string;
  scoringModel: ScoringModel;
  results: LensResultEntry[];
}

export interface PhysicalResultEntry {
  attribute: PhysicalAttributeKey;
  band: ScoringBand;
  bandLabel: string;
  guidance: string;
  reCheckDue: boolean;
  /** Only for URF_ADMIN, TEACHER and FACILITATOR; null while hidden under Under Research. */
  score?: number | null;
}

export interface PhysicalResultsResponse {
  personId: string;
  scoringModel: ScoringModel;
  results: PhysicalResultEntry[];
}

@Injectable()
export class LensService {
  constructor(
    @InjectRepository(Assessment)
    private readonly assessmentRepository: Repository<Assessment>,
    @InjectRepository(Activity)
    private readonly activityRepository: Repository<Activity>,
    @InjectRepository(Response)
    private readonly responseRepository: Repository<Response>,
    @InjectRepository(Intelligence)
    private readonly intelligenceRepository: Repository<Intelligence>,
    private readonly settingsService: SettingsService,
    @InjectRepository(Physical)
    private readonly physicalRepository: Repository<Physical>,
  ) {}

  async getActiveQuestions(): Promise<{
    assessment: Assessment;
    activities: Activity[];
  }> {
    const assessment = await this.assessmentRepository.findOne({
      where: { code: LENS_ASSESSMENT_CODE },
    });

    if (!assessment) {
      throw new NotFoundException(`Lens assessment ${LENS_ASSESSMENT_CODE} not found`);
    }

    const rawActivities = await this.activityRepository.find({
      where: { assessmentId: assessment.id, isActive: true },
    });
    const activities = filterActiveActivitiesForVersion(rawActivities, assessment.activeVersion);

    return { assessment, activities };
  }

  async getReport(
    personId: string,
    options?: { viewerRole?: string; now?: Date },
  ): Promise<LensReportResponse> {
    const { assessment, activities: activeActivities } = await this.getActiveQuestions();
    const scoringSettings = await this.settingsService.getScoringSettings();
    const requireAll64 = await this.settingsService.get('lens.requireAll64');
    const now = options?.now ?? new Date();

    const activeIds = activeActivities.map((a) => a.id);
    const responses =
      activeIds.length > 0
        ? await this.responseRepository.find({
            where: {
              personId,
              activityId: In(activeIds),
              kind: 'ANSWER',
            },
          })
        : [];

    // Each scoring method counts only its own answers; EVIDENCE_STEP stores them as LENS
    const counted = responses.filter(
      (r) => (r.source === 'LENS') === (scoringSettings.model === 'EVIDENCE_STEP'),
    );
    const answeredIds = new Set<string>(
      counted.map((r) => r.activityId).filter((id): id is string => Boolean(id)),
    );
    const answeredCount = answeredIds.size;
    const totalActiveStatements = activeActivities.length;
    const isComplete = totalActiveStatements > 0 && answeredCount >= totalActiveStatements;

    // Spec 1.5 & B3: In LEGACY_SUM mode, enforce all-64 completion when lens.requireAll64 is true
    if (scoringSettings.model === 'LEGACY_SUM' && requireAll64 && !isComplete) {
      throw new UnprocessableEntityException({
        message: `All ${totalActiveStatements} active Lens statements must be answered before generating a report`,
        answeredCount,
        requiredCount: totalActiveStatements,
        missingCount: Math.max(0, totalActiveStatements - answeredCount),
      });
    }

    const isUrfAdmin = normalizeUserRole(options?.viewerRole) === 'URF_ADMIN';
    const showNumbers = canSeeLensNumbers(options?.viewerRole);
    const entries = await this.getScoreEntries(personId, scoringSettings, now);
    const domains = entries.map((entry): LensDomainReportEntry => {
      const { key, legacyKey, domainCode } = entry;
      if (scoringSettings.model === 'EVIDENCE_STEP') {
        // Spec 1.4 & 1.5: Under Research never shows a number to non-admins
        const hideScore = !showNumbers || (entry.band === 'UNDER_RESEARCH' && !isUrfAdmin);
        return {
          key,
          legacyKey,
          domainCode,
          score: hideScore ? null : entry.score,
          ...(showNumbers
            ? { clearCount12m: entry.clearCount12m, lastEvidenceAt: entry.lastEvidenceAt }
            : {}),
          band: entry.band,
          bandLabel: BAND_METADATA[entry.band].label,
          guidance: BAND_METADATA[entry.band].guidance,
          reCheckDue: entry.reCheckDue,
        };
      }

      // LEGACY_SUM mode has no bands
      return {
        key,
        legacyKey,
        domainCode,
        score: showNumbers ? entry.score : null,
        ...(showNumbers ? { clearCount12m: 0, lastEvidenceAt: null } : {}),
        band: null,
        bandLabel: null,
        guidance: null,
        reCheckDue: false,
      };
    });

    return {
      personId,
      assessmentId: assessment.id,
      assessmentCode: assessment.code ?? LENS_ASSESSMENT_CODE,
      instrumentVersion: assessment.activeVersion,
      scoringModel: scoringSettings.model,
      ...(showNumbers ? { answeredCount } : {}),
      totalActiveStatements,
      isComplete,
      domains,
    };
  }

  /**
   * Scores behind the results, report and living plan. EVIDENCE_STEP shows the average of the
   * separate views; the stored running score that mixes every respondent is never shown.
   */
  private async getScoreEntries(
    personId: string,
    settings: ScoringSettings,
    now: Date,
  ): Promise<LensScoreEntry[]> {
    const keysFor = (key: IntelligenceKey) => ({
      key,
      legacyKey: toLegacyIntelligenceKey(key),
      domainCode: INTELLIGENCE_KEY_TO_LENS_DOMAIN[key],
    });

    if (settings.model === 'EVIDENCE_STEP') {
      const responses = await this.responseRepository.find({
        where: { personId },
        relations: ['activity', 'visit'],
      });
      const limit = await this.settingsService.get('lens.viewDifferenceLimit');
      const summaries = buildLensViews(responses, settings, limit, now);
      return INTELLIGENCE_KEYS.map((key) => {
        const { average, ...summary } = summaries[key];
        return { ...keysFor(key), ...summary, score: average };
      });
    }

    const intelligence = await this.intelligenceRepository.findOne({ where: { personId } });
    return INTELLIGENCE_KEYS.map((key) => {
      const score = readOldScore(intelligence, key, settings.start);
      // The old sums keep no count of clear answers; stored meta belongs to the new scoring
      return {
        ...keysFor(key),
        score,
        clearCount12m: 0,
        lastEvidenceAt: null,
        band: getBand(score, 0, settings),
        reCheckDue: isReCheckDue(null, now, settings),
      };
    });
  }

  /**
   * E3: Read Lens results per intelligence. URF_ADMIN and TEACHER get the number and the separate
   * views; everyone else gets band and guidance only. Under Research shows no number to a teacher
   * under EVIDENCE_STEP. LEGACY_SUM has no real bands, so its number always stays visible to them.
   */
  async getResults(
    personId: string,
    options?: { viewerRole?: string; now?: Date },
  ): Promise<LensResultsResponse> {
    const scoringSettings = await this.settingsService.getScoringSettings();
    const isUrfAdmin = normalizeUserRole(options?.viewerRole) === 'URF_ADMIN';
    const showNumbers = canSeeLensNumbers(options?.viewerRole);
    const entries = await this.getScoreEntries(
      personId,
      scoringSettings,
      options?.now ?? new Date(),
    );

    // Rank non-UNDER_RESEARCH intelligences by descending score to flag top 3 strengths
    const top3Keys = new Set(
      entries
        .filter((entry) => entry.band !== 'UNDER_RESEARCH')
        .sort((a, b) => (b.score ?? 0) - (a.score ?? 0))
        .slice(0, 3)
        .map((entry) => entry.key),
    );

    const hidesNumber = (band: ScoringBand) =>
      scoringSettings.model === 'EVIDENCE_STEP' && band === 'UNDER_RESEARCH' && !isUrfAdmin;

    const results = entries.map((entry): LensResultEntry => {
      const base: LensResultEntry = {
        key: entry.key,
        legacyKey: entry.legacyKey,
        domainCode: entry.domainCode,
        band: entry.band,
        bandLabel: BAND_METADATA[entry.band].label,
        guidance: BAND_METADATA[entry.band].guidance,
        top3: top3Keys.has(entry.key),
        reCheckDue: entry.reCheckDue,
      };
      if (!showNumbers) {
        return base;
      }
      return {
        ...base,
        score: hidesNumber(entry.band) ? null : entry.score,
        clearCount12m: entry.clearCount12m,
        lastEvidenceAt: entry.lastEvidenceAt,
        ...(entry.views && {
          views: entry.views.map((view) =>
            hidesNumber(view.band) ? { ...view, score: null } : view,
          ),
          viewsDiffer: entry.viewsDiffer,
        }),
      };
    });

    return {
      personId,
      scoringModel: scoringSettings.model,
      results,
    };
  }

  /**
   * Physical bands, by the Lens band limits and the Lens rule for who sees the number.
   * URF_ADMIN gets every attribute; everyone else only the ones that have bands.
   */
  async getPhysicalResults(
    personId: string,
    options?: { viewerRole?: string; now?: Date },
  ): Promise<PhysicalResultsResponse> {
    const settings = await this.settingsService.getScoringSettings();
    const evidenceStep = settings.model === 'EVIDENCE_STEP';
    const isUrfAdmin = normalizeUserRole(options?.viewerRole) === 'URF_ADMIN';
    const showNumbers = canSeeLensNumbers(options?.viewerRole);
    const now = options?.now ?? new Date();
    const physical = await this.physicalRepository.findOne({ where: { personId } });
    // Counted now, not read from meta: answers stop counting after 12 months without a new one
    const answers = evidenceStep
      ? (
          await this.responseRepository.find({
            where: { personId },
            relations: ['activity', 'visit'],
          })
        ).filter(isPhysicalResponse)
      : [];

    const attributes = isUrfAdmin ? PHYSICAL_ATTRIBUTES : BANDED_PHYSICAL_ATTRIBUTES;
    const results = attributes.map((attribute): PhysicalResultEntry => {
      // The old sums keep no count of clear answers, so they never earn a band.
      const { clearCount12m, lastEvidenceAt } = recompute(
        answers
          .filter((answer) => resolvePhysicalKeyForResponse(answer) === attribute)
          .map((answer) => toRecomputeEvent(answer, settings))
          .filter((event) => event !== null),
        { settings, now },
      );
      const meta = evidenceStep ? physical?.meta?.[attribute] : undefined;
      // Without meta the number is an old sum, which the new scoring does not show.
      // shortcut: both methods share this one number, so going back to the old scoring shows the new one
      const stored = evidenceStep && !meta ? undefined : physical?.data?.[attribute];
      const score = Number(stored ?? settings.start);
      const band = getBand(score, clearCount12m, settings);
      const hideNumber = evidenceStep && band === 'UNDER_RESEARCH' && !isUrfAdmin;
      return {
        attribute,
        band,
        bandLabel: BAND_METADATA[band].label,
        guidance: BAND_METADATA[band].guidance,
        reCheckDue: isReCheckDue(lastEvidenceAt, now, settings),
        ...(showNumbers ? { score: hideNumber ? null : score } : {}),
      };
    });

    return { personId, scoringModel: settings.model, results };
  }
}
