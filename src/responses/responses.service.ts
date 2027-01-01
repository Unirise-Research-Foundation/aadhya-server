import { Injectable, Logger, NotFoundException, BadRequestException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, EntityManager, FindOptionsWhere, IsNull, Repository } from 'typeorm';
import { filterActiveActivitiesForVersion } from '../activities/active-activities.helper';
import {
  INTELLIGENCE_KEYS,
  scoresOfModel,
  toIntelligenceKey,
  toLegacyIntelligenceKey,
  type IntelligenceKey,
} from '../constants/intelligence.constants';
import {
  PHYSICAL_ATTRIBUTES,
  toPhysicalAttributeKey,
  type PhysicalAttributeKey,
} from '../constants/physical.constants';
import { Activity } from '../entities/activity.entity';
import { Assessment } from '../entities/assessment.entity';
import { Intelligence } from '../entities/intelligence.entity';
import { Person } from '../entities/person.entity';
import { Physical } from '../entities/physical.entity';
import { Response } from '../entities/response.entity';
import { Visit } from '../entities/visit.entity';
import { ProjectOStubGuardService } from '../project-o/project-o-guard.service';
import { normalizeUserRole } from '../access/access.constants';
import {
  applyBatch,
  countClearEventsInWindow,
  getBand,
  isReCheckDue,
  lensAnswerToEvent,
  recompute,
  type RespondentRole,
  type ScoreMetaMap,
  type ScoringEvent,
  type ScoringSettings,
} from '../scoring';
import {
  hasOverwrittenPhysicalScores,
  readNewPhysicalScores,
  separatePhysicalScores,
} from '../scoring/physical-scores';
import { toRecomputeEvent } from '../scoring/scoring-recompute.service';
import { SettingsService } from '../settings/settings.service';
import { CreateResponseDto } from './dto/create-response.dto';
import * as fs from 'fs';
import * as path from 'path';

export const VISIT_INACTIVITY_CLOSE_MS = 24 * 60 * 60 * 1000;

const SCORE_FIELDS = [
  'previousScore',
  'newScore',
  'scoreChange',
  'target',
  'strength',
  'setValue',
  // Holds the score change of an edited answer
  'metadata',
] as const;

export interface SubmitAnswerOptions {
  respondentRole?: RespondentRole | null;
  observerId?: string | null;
  profileHidden?: boolean | null;
  recordedBy?: string | null;
  delegatedObserver?: boolean;
  /** Store the answer for this method even while scoring.model is still LEGACY_SUM. */
  scoringModel?: 'EVIDENCE_STEP';
  now?: Date;
}

export interface SubmitAnswerResult {
  scores: Record<string, number>;
  domain: string;
  intelligences?: Record<string, number>;
  meta?: ScoreMetaMap | null;
  visitId?: string;
  visitClosed?: boolean;
  scoringModel?: 'LEGACY_SUM' | 'EVIDENCE_STEP';
  /** False when the answer is stored but does not count until EVIDENCE_STEP is switched on. */
  scoresUpdated?: boolean;
}

// Types for JSON-based activities (legacy)
interface QuestionActivity {
  id: number;
  text: string;
  intelligenceDomain: string;
  domainDisplayName: string;
  options: Array<{
    value: number;
    label: string;
    emoji: string;
    scoreAdjustment: number;
  }>;
}

interface ActivitiesData {
  metadata: {
    title: string;
    description: string;
    version: string;
    totalQuestions: number;
    intelligenceDomains: string[];
  };
  scoring: {
    baseScore: number;
    scoreAdjustments: Record<string, number>;
    description: string;
  };
  answerOptions: Array<{
    value: number;
    label: string;
    emoji: string;
  }>;
  questions: QuestionActivity[];
}

// Attribute keys matching aadhya-web/src/constants/activity-constants.ts (LEGACY_SUM path)
const LEGACY_INTELLIGENCE_ATTRIBUTES = [
  'linguistic',
  'logical-mathematical',
  'spatial',
  'musical',
  'bodily-kinesthetic',
  'interpersonal',
  'intrapersonal',
  'naturalistic',
] as const;

function getResponseTimestamp(response: Response): Date {
  const answeredAt = response.metadata?.answeredAt;
  if (typeof answeredAt === 'string') {
    const parsed = new Date(answeredAt);
    if (!Number.isNaN(parsed.getTime())) {
      return parsed;
    }
  }
  if (response.updatedAt instanceof Date && !Number.isNaN(response.updatedAt.getTime())) {
    return response.updatedAt;
  }
  if (response.createdAt instanceof Date && !Number.isNaN(response.createdAt.getTime())) {
    return response.createdAt;
  }
  return new Date();
}

function getResponseEvidenceTimestamp(response: Response): Date {
  const answeredAt = response.metadata?.answeredAt;
  if (typeof answeredAt === 'string') {
    const parsed = new Date(answeredAt);
    if (!Number.isNaN(parsed.getTime())) {
      return parsed;
    }
  }
  if (
    response.visit?.visitDate instanceof Date &&
    !Number.isNaN(response.visit.visitDate.getTime())
  ) {
    return response.visit.visitDate;
  }
  return getResponseTimestamp(response);
}

function isPhysicalActivity(activity: Activity): boolean {
  if (activity.assessmentKind === 'PHYSICAL' || activity.assessmentKind === 'VISION') {
    return true;
  }
  return (activity.domain ?? '').toLowerCase() === 'physical';
}

function resolveKeyForResponse(
  response: Response,
  isPhysical: boolean,
): IntelligenceKey | PhysicalAttributeKey | null {
  if (isPhysical) {
    const responseIsPhysical =
      response.activity?.assessmentKind === 'PHYSICAL' ||
      response.activity?.assessmentKind === 'VISION' ||
      (response.domain ?? response.activity?.domain ?? '').toLowerCase() === 'physical';
    if (!responseIsPhysical) {
      return null;
    }
    return toPhysicalAttributeKey(response.attribute ?? response.activity?.attribute ?? '');
  }

  const responseIsPhysical =
    response.activity?.assessmentKind === 'PHYSICAL' ||
    response.activity?.assessmentKind === 'VISION' ||
    (response.domain ?? response.activity?.domain ?? '').toLowerCase() === 'physical';
  if (responseIsPhysical) {
    return null;
  }

  return toIntelligenceKey(
    response.activity?.intelligence ?? response.attribute ?? response.activity?.attribute ?? '',
  );
}

/** Session notes, score changes and Lens answers have a source; old-scoring answers do not. */
function isOwnOldAnswer(row: Response, viewerId: string): boolean {
  // The oldest rows do not say who answered, so they stay visible
  return !row.source && (row.metadata?.answeredBy ?? viewerId) === viewerId;
}

function withoutScores(row: Response): Partial<Response> {
  const visible: Partial<Response> = { ...row };
  for (const field of SCORE_FIELDS) {
    delete visible[field];
  }
  return visible;
}

@Injectable()
export class ResponsesService {
  private readonly logger = new Logger(ResponsesService.name);
  private activitiesData: ActivitiesData;

  constructor(
    @InjectRepository(Response)
    private readonly responseRepository: Repository<Response>,
    @InjectRepository(Activity)
    private readonly activityRepository: Repository<Activity>,
    private readonly settingsService: SettingsService,
    private readonly dataSource: DataSource,
    private readonly projectOGuard: ProjectOStubGuardService,
  ) {
    this.loadActivities();
  }

  private loadActivities(): void {
    const possiblePaths = [
      path.join(__dirname, '../data/multiple-intelligences-questions.json'),
      path.join(process.cwd(), 'src/data/multiple-intelligences-questions.json'),
      path.join(process.cwd(), 'dist/data/multiple-intelligences-questions.json'),
    ];

    let filePath: string | null = null;
    for (const possiblePath of possiblePaths) {
      if (fs.existsSync(possiblePath)) {
        filePath = possiblePath;
        break;
      }
    }

    if (!filePath) {
      throw new Error('Could not find multiple-intelligences-questions.json file');
    }

    const fileContent = fs.readFileSync(filePath, 'utf-8');
    this.activitiesData = JSON.parse(fileContent);
  }

  private getActivityById(questionId: number): QuestionActivity | undefined {
    return this.activitiesData.questions.find((q) => q.id === questionId);
  }

  async create(createResponseDto: CreateResponseDto): Promise<Response> {
    const response = this.responseRepository.create(createResponseDto);
    return await this.responseRepository.save(response);
  }

  async findAll(options?: {
    personId?: string;
    activityId?: string;
    limit?: number;
    offset?: number;
  }): Promise<Response[]> {
    const where: FindOptionsWhere<Response> = {};

    if (options?.personId) {
      where.personId = options.personId;
    }

    if (options?.activityId) {
      where.activityId = options.activityId;
    }

    return await this.responseRepository.find({
      where,
      relations: ['person', 'activity'],
      order: { createdAt: 'DESC' },
      take: options?.limit || 100,
      skip: options?.offset || 0,
    });
  }

  async findOne(id: string): Promise<Response | null> {
    return await this.responseRepository.findOne({
      where: { id },
      relations: ['person', 'activity'],
    });
  }

  async findByPerson(personId: string): Promise<Response[]> {
    return await this.responseRepository.find({
      where: { personId },
      relations: ['activity'],
      order: { createdAt: 'DESC' },
    });
  }

  async findByActivity(activityId: string): Promise<Response[]> {
    return await this.responseRepository.find({
      where: { activityId },
      relations: ['person'],
      order: { createdAt: 'DESC' },
    });
  }

  /**
   * A non-admin gets only the answers they gave themselves, under both models: no answers by other
   * people, session notes or reasons for score changes. EVIDENCE_STEP also leaves out the scores,
   * and LEGACY_SUM the Lens answers stored for EVIDENCE_STEP. Physical scores are never sent.
   */
  async forViewer(
    rows: Response[],
    viewer?: { id: string; role?: string },
  ): Promise<Partial<Response>[]> {
    if (!(await this.settingsService.hidesRawScoresFrom(viewer?.role))) {
      if (normalizeUserRole(viewer?.role) === 'URF_ADMIN') {
        return rows;
      }
      return rows
        .filter((row) => viewer && isOwnOldAnswer(row, viewer.id))
        .map((row) => (row.domain === 'physical' ? withoutScores(row) : row));
    }
    return rows
      .filter((row) => row.kind === 'ANSWER' && viewer && row.observerId === viewer.id)
      .map(withoutScores);
  }

  /** The caller's own answers for their own pages: only one scoring method's, for admins too. */
  async findOwnHistory(viewer: { id: string; role?: string }): Promise<Partial<Response>[]> {
    const rows = await this.findByPerson(viewer.id);
    const evidenceStep = (await this.settingsService.get('scoring.model')) === 'EVIDENCE_STEP';
    return await this.forViewer(
      rows.filter((row) => row.kind === 'ANSWER' && Boolean(row.source) === evidenceStep),
      viewer,
    );
  }

  /** The answers the viewer gave about one person, without scores. */
  async findOwnAnswersAbout(
    personId: string,
    viewerId: string,
    forLens = false,
  ): Promise<Partial<Response>[]> {
    const rows = await this.findByPerson(personId);
    // Old-scoring answers don't count under EVIDENCE_STEP, so they must not look answered there
    const evidenceStep =
      forLens || (await this.settingsService.get('scoring.model')) === 'EVIDENCE_STEP';
    return rows
      .filter(
        (row) =>
          row.kind === 'ANSWER' &&
          (evidenceStep ? row.observerId : row.metadata?.answeredBy) === viewerId,
      )
      .map(withoutScores);
  }

  async getPersonStats(
    personId: string,
    viewerRole?: string,
  ): Promise<{
    totalResponses: number;
    totalScoreGained?: number;
    averageTimeSpent: number;
  }> {
    const rows = await this.responseRepository.find({
      where: { personId },
    });
    const isAdmin = normalizeUserRole(viewerRole) === 'URF_ADMIN';
    const hidesScores = await this.settingsService.hidesRawScoresFrom(viewerRole);
    // Non-admins only read their own stats, so personId is the viewer
    const responses =
      isAdmin || hidesScores ? rows : rows.filter((row) => isOwnOldAnswer(row, personId));

    const totalResponses = responses.length;
    const totalScoreGained = responses
      .filter((r) => isAdmin || r.domain !== 'physical')
      .reduce((sum, r) => sum + (r.scoreChange || 0), 0);
    const totalTimeSpent = responses.reduce((sum, r) => sum + (r.timeSpentSeconds || 0), 0);
    const averageTimeSpent = totalResponses > 0 ? totalTimeSpent / totalResponses : 0;

    return {
      totalResponses,
      ...(hidesScores ? {} : { totalScoreGained }),
      averageTimeSpent,
    };
  }

  async submitAnswer(
    activityId: string,
    optionValue: number,
    personId: string,
    timeSpentSeconds?: number,
    options?: SubmitAnswerOptions,
  ): Promise<SubmitAnswerResult> {
    const scoringModel = await this.settingsService.get('scoring.model');
    if (scoringModel === 'EVIDENCE_STEP' || options?.scoringModel === 'EVIDENCE_STEP') {
      return this.submitAnswerEvidenceStep(
        activityId,
        optionValue,
        personId,
        timeSpentSeconds,
        options,
      );
    }

    return this.submitAnswerLegacy(
      activityId,
      optionValue,
      personId,
      timeSpentSeconds,
      options?.observerId,
    );
  }

  /** The statements now in use beside this one; refuses when this one is no longer in use. */
  private async findActiveStatements(
    activityRepo: Repository<Activity>,
    activity: Activity,
    assessment?: Assessment | null,
  ): Promise<Activity[]> {
    const rows = activity.assessmentId
      ? await activityRepo.find({
          where: { assessmentId: activity.assessmentId, isActive: true },
        })
      : [activity];
    const active = filterActiveActivitiesForVersion(rows, assessment?.activeVersion);
    if (!active.some((row) => row.id === activity.id)) {
      throw new BadRequestException('This statement is no longer in use');
    }
    return active;
  }

  private async submitAnswerLegacy(
    activityId: string,
    optionValue: number,
    personId: string,
    timeSpentSeconds?: number,
    answeredBy?: string | null,
  ): Promise<SubmitAnswerResult> {
    const activity = await this.activityRepository.findOne({
      where: { id: activityId },
      relations: ['assessment'],
    });

    if (!activity) {
      throw new NotFoundException(`Activity with ID ${activityId} not found`);
    }
    await this.findActiveStatements(this.activityRepository, activity, activity.assessment);

    const domain = activity.domain;
    const attribute = activity.attribute || activity.domain;

    const options = (activity.metadata?.options || []) as Array<{
      value: number;
      label: string;
      scoreAdjustment: number;
    }>;
    const selectedOption = options.find((opt: any) => opt.value === optionValue);

    if (!selectedOption) {
      throw new BadRequestException(
        `Option with value ${optionValue} not found for activity ${activityId}`,
      );
    }

    const scoreAdjustment = selectedOption.scoreAdjustment;

    const physical = domain === 'physical';
    const baseScore = this.activitiesData.scoring.baseScore;

    return this.dataSource.transaction(async (manager) => {
      const responseRepo = manager.getRepository(Response);
      // Locked first, so answers sent at the same time are added one after the other
      const domainRecord = await this.lockOrCreateScoreRecord(
        manager,
        physical,
        personId,
        baseScore,
        physical ? PHYSICAL_ATTRIBUTES : LEGACY_INTELLIGENCE_ATTRIBUTES,
      );
      const domainData = domainRecord.data!;

      const existingResponse = await responseRepo.findOne({
        // Answers stored for EVIDENCE_STEP have a source and must not be overwritten here
        where: { personId, activityId, source: IsNull() },
        order: { createdAt: 'DESC' },
      });

      if (domainData[attribute] === undefined) {
        domainData[attribute] = baseScore;
      }

      let actualScoreAdjustment = scoreAdjustment;

      if (existingResponse) {
        const oldScoreChange = existingResponse.scoreChange || 0;
        const scoreDelta = scoreAdjustment - oldScoreChange;
        actualScoreAdjustment = scoreDelta;

        const previousScore = domainData[attribute];

        existingResponse.responseData = {
          optionValue,
          attribute,
        };
        existingResponse.previousScore = previousScore;
        existingResponse.newScore = previousScore + scoreDelta;
        existingResponse.scoreChange = scoreAdjustment;
        if (timeSpentSeconds !== undefined) {
          existingResponse.timeSpentSeconds = timeSpentSeconds;
        }
        existingResponse.metadata = {
          ...existingResponse.metadata,
          activityType: activity.type,
          updated: true,
          oldScoreChange,
          scoreDelta,
          answeredBy,
        };

        await responseRepo.save(existingResponse);
      } else {
        const previousScore = domainData[attribute];

        const created = responseRepo.create({
          personId,
          activityId,
          domain: activity.domain,
          attribute,
          responseData: {
            optionValue,
            attribute,
          },
          previousScore,
          newScore: previousScore + scoreAdjustment,
          scoreChange: scoreAdjustment,
          timeSpentSeconds,
          metadata: {
            activityType: activity.type,
            answeredBy,
          },
        });
        await responseRepo.save(created);
      }

      domainData[attribute] += actualScoreAdjustment;
      domainData[attribute] = Math.max(0, Math.min(100, domainData[attribute]));

      await (manager.getRepository(physical ? Physical : Intelligence) as Repository<any>).save(
        domainRecord,
      );

      // The intelligence record also holds the scores of the new scoring
      const scores = physical ? domainData : scoresOfModel(domainRecord, 'LEGACY_SUM');
      return {
        scores,
        domain,
        ...(domain === 'intelligence' ? { intelligences: scores } : {}),
      };
    });
  }

  private async lockOrCreateScoreRecord(
    manager: EntityManager,
    isPhysical: boolean,
    personId: string,
    startScore: number,
    keys: ReadonlyArray<string>,
  ): Promise<Intelligence | Physical> {
    const entityClass = isPhysical ? Physical : Intelligence;

    const buildInitialScores = (): Record<string, number> => {
      const scores: Record<string, number> = {};
      for (const k of keys) {
        scores[k] = startScore;
      }
      return scores;
    };

    let record = await manager
      .createQueryBuilder(entityClass, 'score')
      .setLock('pessimistic_write')
      .where('score.personId = :personId', { personId })
      .getOne();

    if (!record) {
      await manager
        .createQueryBuilder()
        .insert()
        .into(entityClass)
        .values({ personId, data: buildInitialScores() as any })
        .orIgnore()
        .execute();

      record = await manager
        .createQueryBuilder(entityClass, 'score')
        .setLock('pessimistic_write')
        .where('score.personId = :personId', { personId })
        .getOne();
    }

    if (!record) {
      throw new NotFoundException(`Could not lock score record for person ${personId}`);
    }

    if (isPhysical && hasOverwrittenPhysicalScores(record)) {
      const answers = await manager.getRepository(Response).find({ where: { personId } });
      separatePhysicalScores(record, answers);
    }

    if (!record.data) {
      record.data = buildInitialScores();
    } else {
      for (const k of keys) {
        if (record.data[k] === undefined) {
          record.data[k] = startScore;
        }
      }
    }

    return record;
  }

  /** Scores the stored evidence gives, for opening a visit while the score record holds old sums. */
  private async replayScores(
    manager: EntityManager,
    personId: string,
    physical: boolean,
    settings: ScoringSettings,
    now: Date,
  ): Promise<Record<string, number>> {
    const rows = await manager.getRepository(Response).find({
      where: { personId },
      relations: ['activity', 'visit'],
    });
    const keys = physical ? PHYSICAL_ATTRIBUTES : INTELLIGENCE_KEYS;
    return Object.fromEntries(
      keys.map((key) => {
        const events = rows
          .filter((row) => resolveKeyForResponse(row, physical) === key)
          .map((row) => toRecomputeEvent(row, settings))
          .filter((event) => event !== null);
        const storageKey = physical ? key : toLegacyIntelligenceKey(key as IntelligenceKey);
        return [storageKey, recompute(events, { settings, now }).score];
      }),
    );
  }

  private async submitAnswerEvidenceStep(
    activityId: string,
    optionValue: number,
    personId: string,
    timeSpentSeconds?: number,
    options?: SubmitAnswerOptions,
  ): Promise<SubmitAnswerResult> {
    if (
      typeof optionValue !== 'number' ||
      !Number.isInteger(optionValue) ||
      optionValue < 1 ||
      optionValue > 5
    ) {
      throw new BadRequestException(`Answer code must be an integer between 1 and 5`);
    }

    const now = options?.now ?? new Date();
    if (!(now instanceof Date) || Number.isNaN(now.getTime())) {
      throw new BadRequestException('Invalid answer timestamp');
    }

    const settings = await this.settingsService.getScoringSettings();
    const respondentRole = options?.respondentRole ?? null;

    let mappedEvent: ScoringEvent | null;
    try {
      mappedEvent = lensAnswerToEvent(optionValue, {
        respondentRole: respondentRole ?? undefined,
        settings,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Invalid answer code';
      throw new BadRequestException(message);
    }

    if (!mappedEvent) {
      throw new BadRequestException(`Answer code ${optionValue} did not produce a valid event`);
    }

    return this.dataSource.transaction(async (manager) => {
      const personRepo = manager.getRepository(Person);
      const activityRepo = manager.getRepository(Activity);
      const assessmentRepo = manager.getRepository(Assessment);
      const visitRepo = manager.getRepository(Visit);
      const responseRepo = manager.getRepository(Response);

      const person = await personRepo.findOne({ where: { id: personId } });
      if (!person) {
        throw new NotFoundException(`Person with ID ${personId} not found`);
      }

      const stubGuard = await this.projectOGuard.checkAndGuard(person, 'MATCHING');

      const activity = await activityRepo.findOne({
        where: { id: activityId },
        relations: ['assessment'],
      });

      if (!activity) {
        throw new NotFoundException(`Activity with ID ${activityId} not found`);
      }

      const metadataOptions = activity.metadata?.options;
      if (Array.isArray(metadataOptions) && metadataOptions.length > 0) {
        const matched = metadataOptions.find((opt: any) => opt?.value === optionValue);
        if (!matched) {
          throw new BadRequestException(
            `Option with value ${optionValue} not found for activity ${activityId}`,
          );
        }
      }

      const assessment =
        activity.assessment ??
        (activity.assessmentId
          ? await assessmentRepo.findOne({ where: { id: activity.assessmentId } })
          : null);
      const activeActivities = await this.findActiveStatements(activityRepo, activity, assessment);

      const physical = isPhysicalActivity(activity);
      let canonicalKey: IntelligenceKey | PhysicalAttributeKey | null;
      let storageKey: string;

      if (physical) {
        canonicalKey = toPhysicalAttributeKey(activity.attribute);
        if (!canonicalKey) {
          throw new BadRequestException(
            `Activity ${activityId} does not map to a known physical attribute`,
          );
        }
        storageKey = canonicalKey;
      } else {
        canonicalKey = toIntelligenceKey(activity.intelligence ?? activity.attribute ?? '');
        if (!canonicalKey) {
          throw new BadRequestException(
            `Activity ${activityId} does not map to a known intelligence key`,
          );
        }
        storageKey = toLegacyIntelligenceKey(canonicalKey);
      }

      // Row-level lock (SELECT ... FOR UPDATE) serializes concurrent updates for this person.
      // Under LEGACY_SUM the score record holds the old sums, so it is neither read nor changed.
      const scoreRecord =
        settings.model === 'EVIDENCE_STEP'
          ? await this.lockOrCreateScoreRecord(
              manager,
              physical,
              personId,
              settings.start,
              // Old physical scores have the same names, so none are filled in here
              physical ? [] : INTELLIGENCE_KEYS.map((k) => toLegacyIntelligenceKey(k)),
            )
          : null;
      const readScores = (record: Intelligence | Physical): Record<string, number> =>
        physical
          ? readNewPhysicalScores(record, settings.start)
          : scoresOfModel(record, 'EVIDENCE_STEP');
      if (!scoreRecord) {
        await manager
          .createQueryBuilder(Person, 'person')
          .setLock('pessimistic_write')
          .where('person.id = :personId', { personId })
          .getOne();
      }

      // Find open visit for (personId, assessmentId)
      let visit = await visitRepo.findOne({
        where: {
          personId,
          assessmentId: activity.assessmentId,
          closedAt: IsNull(),
        },
        order: { openedAt: 'DESC' },
      });

      let visitResponses: Response[] = [];

      if (visit) {
        visitResponses = await responseRepo.find({
          where: { visitId: visit.id, personId, kind: 'ANSWER' },
          relations: ['activity'],
        });

        // 24-hour inactivity close rule
        let lastAnswerMs =
          visit.openedAt instanceof Date
            ? visit.openedAt.getTime()
            : new Date(visit.openedAt).getTime();
        for (const existing of visitResponses) {
          const ts = getResponseTimestamp(existing).getTime();
          if (ts > lastAnswerMs) {
            lastAnswerMs = ts;
          }
        }

        if (now.getTime() - lastAnswerMs >= VISIT_INACTIVITY_CLOSE_MS) {
          visit.closedAt = new Date(lastAnswerMs + VISIT_INACTIVITY_CLOSE_MS);
          await visitRepo.save(visit);
          visit = null;
          visitResponses = [];
        }
      }

      if (!visit) {
        // Capture scoreAtVisitStart at open
        const startSnapshot: Record<string, number> = {};
        const startScores =
          (scoreRecord && readScores(scoreRecord)) ??
          (await this.replayScores(manager, personId, physical, settings, now));
        if (physical) {
          for (const attr of PHYSICAL_ATTRIBUTES) {
            startSnapshot[attr] = Number(startScores[attr] ?? settings.start);
          }
        } else {
          for (const k of INTELLIGENCE_KEYS) {
            const legacy = toLegacyIntelligenceKey(k);
            startSnapshot[k] = Number(startScores[legacy] ?? settings.start);
          }
        }

        visit = visitRepo.create({
          personId,
          assessmentId: activity.assessmentId,
          source: 'LENS',
          visitDate: now,
          openedAt: now,
          closedAt: null,
          scoreAtVisitStart: startSnapshot,
          instrumentVersion: assessment?.activeVersion ?? activity.version ?? 1,
          respondentRoles: respondentRole ? [respondentRole] : [],
          idStub: stubGuard.idStub,
          consentStub: stubGuard.consentStub,
        });
        visit = await visitRepo.save(visit);
        visitResponses = [];
      } else if (respondentRole && !(visit.respondentRoles ?? []).includes(respondentRole)) {
        visit.respondentRoles = [...(visit.respondentRoles ?? []), respondentRole];
        await visitRepo.save(visit);
      }

      // Replace this person's own answer to the same question inside this open visit
      const existingInVisit = visitResponses.find(
        (r) =>
          r.activityId === activity.id &&
          (r.respondentRole ?? null) === respondentRole &&
          (r.observerId ?? null) === (options?.observerId ?? null),
      );

      let savedResponse: Response;

      if (existingInVisit) {
        existingInVisit.answerCode = optionValue;
        existingInVisit.target = mappedEvent.target;
        existingInVisit.strength = mappedEvent.strength;
        existingInVisit.activityVersion = activity.version ?? 1;
        existingInVisit.profileHidden =
          options?.profileHidden ?? existingInVisit.profileHidden ?? null;
        existingInVisit.observerId = options?.observerId ?? existingInVisit.observerId ?? null;
        existingInVisit.idStub = stubGuard.idStub;
        existingInVisit.consentStub = stubGuard.consentStub;
        existingInVisit.responseData = {
          optionValue,
          answerCode: optionValue,
          attribute: activity.attribute,
          ...(physical ? {} : { intelligence: canonicalKey }),
        };
        if (timeSpentSeconds !== undefined) {
          existingInVisit.timeSpentSeconds = timeSpentSeconds;
        }
        existingInVisit.metadata = {
          ...(existingInVisit.metadata ?? {}),
          activityType: activity.type,
          answeredAt: now.toISOString(),
          updated: true,
          ...(options?.delegatedObserver
            ? { delegatedObserver: true, recordedBy: options.recordedBy ?? null }
            : {}),
        };
        existingInVisit.updatedAt = now;
        existingInVisit.activity = activity;
        savedResponse = await responseRepo.save(existingInVisit);
      } else {
        const created = responseRepo.create({
          personId,
          activityId: activity.id,
          visitId: visit.id,
          domain: activity.domain,
          attribute: activity.attribute || canonicalKey,
          respondentRole,
          target: mappedEvent.target,
          strength: mappedEvent.strength,
          source: 'LENS',
          profileHidden: options?.profileHidden ?? null,
          observerId: options?.observerId ?? null,
          imported: false,
          idStub: stubGuard.idStub,
          consentStub: stubGuard.consentStub,
          kind: 'ANSWER',
          answerCode: optionValue,
          activityVersion: activity.version ?? 1,
          timeSpentSeconds,
          responseData: {
            optionValue,
            answerCode: optionValue,
            attribute: activity.attribute,
            ...(physical ? {} : { intelligence: canonicalKey }),
          },
          metadata: {
            activityType: activity.type,
            answeredAt: now.toISOString(),
            ...(options?.delegatedObserver
              ? { delegatedObserver: true, recordedBy: options.recordedBy ?? null }
              : {}),
          },
          createdAt: now,
          updatedAt: now,
        });
        created.activity = activity;
        savedResponse = await responseRepo.save(created);
        savedResponse.activity = activity;
        visitResponses.push(savedResponse);
      }

      if (options?.delegatedObserver) {
        this.logger.warn('URF_ADMIN submitted Lens answer on behalf of another observer (audited)');
      }

      // Auto-close visit if all active statements in this assessment have been answered
      if (activity.assessmentId) {
        const answeredIds = new Set(
          visitResponses.map((r) => r.activityId).filter((id): id is string => Boolean(id)),
        );
        if (activeActivities.every((a) => answeredIds.has(a.id))) {
          visit.closedAt = now;
          await visitRepo.save(visit);
        }
      }

      const domain = physical ? 'physical' : 'intelligence';
      if (!scoreRecord) {
        return {
          scores: {},
          domain,
          visitId: visit.id,
          visitClosed: visit.closedAt !== null,
          scoringModel: settings.model,
          scoresUpdated: false,
        };
      }

      // Recompute batch from scoreAtVisitStart for the affected key using current settings
      const validRespondentRoles = new Set<string>(['TEACHER', 'PARENT', 'FACILITATOR', 'STUDENT']);
      const batchEvents: ScoringEvent[] = [];
      for (const resp of visitResponses) {
        if (resolveKeyForResponse(resp, physical) !== canonicalKey) {
          continue;
        }
        if (resp.source === 'LENS' && resp.answerCode !== null && resp.answerCode !== undefined) {
          const role =
            resp.respondentRole && validRespondentRoles.has(resp.respondentRole)
              ? (resp.respondentRole as RespondentRole)
              : undefined;
          const reEvaluated = lensAnswerToEvent(resp.answerCode, {
            respondentRole: role,
            settings,
          });
          if (reEvaluated) {
            batchEvents.push({
              ...reEvaluated,
              profileHidden: resp.profileHidden ?? undefined,
              imported: resp.imported,
            });
            continue;
          }
        }
        batchEvents.push({
          target: resp.target ?? null,
          strength: Number(resp.strength ?? 0),
          profileHidden: resp.profileHidden ?? undefined,
          imported: resp.imported,
        });
      }

      const startScore = Number(visit.scoreAtVisitStart?.[canonicalKey] ?? settings.start);
      const personResponses = await responseRepo.find({
        where: { personId },
        relations: ['activity', 'visit'],
      });
      // A change by hand or a session since the visit opened is not in its start score: replay all
      const openedMs = new Date(visit.openedAt).getTime();
      const changedSinceOpen = personResponses.some(
        (r) =>
          r.visitId !== visit.id &&
          resolveKeyForResponse(r, physical) === canonicalKey &&
          // Not updatedAt: the database sets it without a time zone
          new Date(r.metadata?.recordedAt ?? getResponseTimestamp(r)).getTime() >= openedMs,
      );
      const newScore = changedSinceOpen
        ? (await this.replayScores(manager, personId, physical, settings, now))[storageKey]
        : applyBatch(startScore, batchEvents, settings);

      const previousLiveScore = Number(readScores(scoreRecord)[storageKey] ?? settings.start);
      savedResponse.previousScore = previousLiveScore;
      savedResponse.newScore = newScore;
      savedResponse.scoreChange = newScore - previousLiveScore;
      await responseRepo.save(savedResponse);

      // Compute clearCount12m, lastEvidenceAt, band, reCheckDue across all person's evidence for this key
      const clearEvidenceEvents: Array<{ strength: number; occurredAt: Date }> = [];
      let lastEvidenceAt: Date | null = null;
      for (const resp of personResponses) {
        if (resolveKeyForResponse(resp, physical) !== canonicalKey) {
          continue;
        }
        const strength = Number(resp.strength ?? 0);
        if (strength > 0) {
          const occurredAt = getResponseEvidenceTimestamp(resp);
          clearEvidenceEvents.push({ strength, occurredAt });
          if (!lastEvidenceAt || occurredAt.getTime() > lastEvidenceAt.getTime()) {
            lastEvidenceAt = occurredAt;
          }
        }
      }

      const clearCount12m = countClearEventsInWindow(
        clearEvidenceEvents,
        now,
        settings.clearWindowDays,
      );
      const band = getBand(newScore, clearCount12m, settings);
      const reCheckDue = isReCheckDue(lastEvidenceAt, now, settings);

      if (!physical) {
        scoreRecord.data = {
          ...scoreRecord.data,
          [storageKey]: newScore,
        };
      }
      scoreRecord.meta = {
        ...(scoreRecord.meta ?? {}),
        [storageKey]: {
          clearCount12m,
          lastEvidenceAt: lastEvidenceAt ? lastEvidenceAt.toISOString() : null,
          band,
          reCheckDue,
          ...(physical ? { score: newScore } : {}),
        },
      };

      const scoreRepo = physical
        ? manager.getRepository(Physical)
        : manager.getRepository(Intelligence);
      await (scoreRepo as Repository<any>).save(scoreRecord);

      const scores = readScores(scoreRecord);

      return {
        scores,
        domain,
        ...(physical ? {} : { intelligences: scores }),
        meta: scoreRecord.meta,
        visitId: visit.id,
        visitClosed: visit.closedAt !== null,
        scoringModel: 'EVIDENCE_STEP',
      };
    });
  }
}
