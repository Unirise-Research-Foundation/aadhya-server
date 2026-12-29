import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { DataSource, type EntityManager } from 'typeorm';
import { AccessService } from '../access/access.service';
import {
  INTELLIGENCE_KEYS,
  INTELLIGENCE_KEY_TO_ACTIVITY_ATTRIBUTE,
  readOldScore,
  toIntelligenceKey,
  toLegacyIntelligenceKey,
  type IntelligenceKey,
} from '../constants/intelligence.constants';
import { Intelligence } from '../entities/intelligence.entity';
import { OverrideRequest } from '../entities/override-request.entity';
import { Person } from '../entities/person.entity';
import { Response } from '../entities/response.entity';
import { clamp, type ScoringSettings } from '../scoring';
import { buildLensViews } from '../scoring/lens-views';
import { ScoringRecomputeService } from '../scoring/scoring-recompute.service';
import { SettingsService } from '../settings/settings.service';
import type {
  CreateOverrideRequestDto,
  RejectOverrideRequestDto,
} from './dto/create-override-request.dto';

@Injectable()
export class OverridesService {
  constructor(
    private readonly dataSource: DataSource,
    private readonly settingsService: SettingsService,
    private readonly scoringRecomputeService: ScoringRecomputeService,
    private readonly accessService: AccessService,
  ) {}

  async createRequest(
    dto: CreateOverrideRequestDto,
    requestedBy: string,
    now: Date = new Date(),
  ): Promise<OverrideRequest> {
    const intelligenceKey = toIntelligenceKey(dto.intelligence);
    if (!intelligenceKey) {
      throw new BadRequestException(`Unknown intelligence key: "${dto.intelligence}"`);
    }

    const trimmedReason = typeof dto.reason === 'string' ? dto.reason.trim() : '';
    if (!trimmedReason) {
      throw new BadRequestException('reason is required for an override request');
    }

    if (typeof dto.requestedValue !== 'number' || !Number.isFinite(dto.requestedValue)) {
      throw new BadRequestException('requestedValue must be a finite number');
    }

    const settings = await this.settingsService.getScoringSettings();
    if (dto.requestedValue < settings.floor || dto.requestedValue > settings.cap) {
      throw new BadRequestException(
        `requestedValue must be between ${settings.floor} and ${settings.cap}`,
      );
    }

    return this.dataSource.transaction(async (manager) => {
      const personRepo = manager.getRepository(Person);
      const overrideRepo = manager.getRepository(OverrideRequest);

      const person = await personRepo.findOne({ where: { id: dto.personId } });
      if (!person) {
        throw new NotFoundException(`Person with ID ${dto.personId} not found`);
      }

      const currentValue = await this.readCurrentValue(
        manager,
        dto.personId,
        intelligenceKey,
        settings,
        now,
      );

      if (dto.requestedValue === currentValue) {
        throw new BadRequestException('requestedValue must differ from currentValue');
      }

      const entity = overrideRepo.create({
        personId: dto.personId,
        intelligence: intelligenceKey,
        currentValue,
        requestedValue: dto.requestedValue,
        reason: trimmedReason,
        requestedBy,
        requestedAt: now,
        status: 'PENDING',
        appliedBy: null,
        appliedAt: null,
        confirmedBy: null,
        confirmedAt: null,
        rejectedBy: null,
        rejectedReason: null,
        responseId: null,
      });

      return overrideRepo.save(entity);
    });
  }

  /** The score people see now. Locks the score row, so answers cannot change it before we decide. */
  private async readCurrentValue(
    manager: EntityManager,
    personId: string,
    key: IntelligenceKey,
    settings: ScoringSettings,
    now: Date,
  ): Promise<number> {
    const intelligence = await manager
      .createQueryBuilder(Intelligence, 'score')
      .setLock('pessimistic_write')
      .where('score.personId = :personId', { personId })
      .getOne();
    if (settings.model !== 'EVIDENCE_STEP') {
      return readOldScore(intelligence, key, settings.start);
    }
    const stored = Number(intelligence?.data?.[toLegacyIntelligenceKey(key)] ?? settings.start);
    // Raise or lower is judged against the average people see, not the stored running score
    const responses = await manager.getRepository(Response).find({
      where: { personId },
      relations: ['activity', 'visit'],
    });
    const limit = await this.settingsService.get('lens.viewDifferenceLimit');
    return buildLensViews(responses, settings, limit, now)[key].average ?? stored;
  }

  /** The score may have changed since the request, so compare with the score now. */
  private async refreshDirection(
    manager: EntityManager,
    override: OverrideRequest,
    settings: ScoringSettings,
    now: Date,
  ): Promise<'RAISE' | 'LOWER'> {
    override.currentValue = await this.readCurrentValue(
      manager,
      override.personId,
      override.intelligence,
      settings,
      now,
    );
    const requestedValue = Number(override.requestedValue);
    if (requestedValue === override.currentValue) {
      throw new BadRequestException('requestedValue must differ from currentValue');
    }
    return requestedValue > override.currentValue ? 'RAISE' : 'LOWER';
  }

  private async lockOverrideRequest(
    manager: EntityManager,
    overrideId: string,
  ): Promise<OverrideRequest> {
    const row = await manager
      .createQueryBuilder(OverrideRequest, 'override')
      .setLock('pessimistic_write')
      .where('override.id = :id', { id: overrideId })
      .getOne();

    if (!row) {
      throw new NotFoundException(`Override request with ID ${overrideId} not found`);
    }
    return row;
  }

  private async writeOverrideEventAndRecompute(
    manager: EntityManager,
    overrideRequest: OverrideRequest,
    settings: ScoringSettings,
    now: Date,
    auditMetadata: Record<string, unknown>,
  ): Promise<Response> {
    const responseRepo = manager.getRepository(Response);
    const clampedValue = clamp(
      Number(overrideRequest.requestedValue),
      settings.floor,
      settings.cap,
    );

    const overrideEvent = responseRepo.create({
      personId: overrideRequest.personId,
      activityId: null,
      visitId: null,
      domain: 'intelligence',
      attribute: overrideRequest.intelligence,
      respondentRole: null,
      target: null,
      strength: null,
      source: 'OVERRIDE',
      profileHidden: null,
      observerId: overrideRequest.confirmedBy ?? overrideRequest.appliedBy,
      imported: false,
      idStub: false,
      consentStub: false,
      setValue: clampedValue,
      kind: 'OVERRIDE',
      answerCode: null,
      activityVersion: null,
      previousScore: Number(overrideRequest.currentValue),
      newScore: clampedValue,
      scoreChange: clampedValue - Number(overrideRequest.currentValue),
      responseData: {
        intelligence: overrideRequest.intelligence,
        setValue: clampedValue,
        overrideRequestId: overrideRequest.id,
      },
      metadata: {
        overrideRequestId: overrideRequest.id,
        reason: overrideRequest.reason,
        answeredAt: now.toISOString(),
        ...auditMetadata,
      },
      createdAt: now,
      updatedAt: now,
    });

    const savedResponse = await responseRepo.save(overrideEvent);

    if (settings.model === 'EVIDENCE_STEP') {
      await this.scoringRecomputeService.recomputeIntelligenceInTransaction(
        manager,
        overrideRequest.personId,
        settings,
        now,
      );
    } else {
      const intelligenceRepo = manager.getRepository(Intelligence);
      let intel = await intelligenceRepo.findOne({ where: { personId: overrideRequest.personId } });
      const legacyKey = toLegacyIntelligenceKey(overrideRequest.intelligence);
      if (!intel) {
        const initialData: Record<string, number> = {};
        for (const k of INTELLIGENCE_KEYS) {
          initialData[INTELLIGENCE_KEY_TO_ACTIVITY_ATTRIBUTE[k]] = settings.start;
        }
        intel = intelligenceRepo.create({
          personId: overrideRequest.personId,
          data: initialData,
          meta: null,
        });
      }
      // Old answers go on from the lowercase name. Rehearsals read the uppercase one first, so keep
      // it equal where it exists, but do not create it: later old answers would not move it.
      intel.data = {
        ...(intel.data ?? {}),
        [INTELLIGENCE_KEY_TO_ACTIVITY_ATTRIBUTE[overrideRequest.intelligence]]: clampedValue,
        ...(intel.data?.[legacyKey] === undefined ? {} : { [legacyKey]: clampedValue }),
      };
      await intelligenceRepo.save(intel);
    }

    return savedResponse;
  }

  async apply(
    overrideId: string,
    adminUser: { id: string; role?: string },
    now: Date = new Date(),
  ): Promise<OverrideRequest> {
    const settings = await this.settingsService.getScoringSettings();

    return this.dataSource.transaction(async (manager) => {
      const overrideRepo = manager.getRepository(OverrideRequest);
      const override = await this.lockOverrideRequest(manager, overrideId);

      if (override.status !== 'PENDING') {
        throw new ConflictException(
          `Override request ${overrideId} cannot be applied because its status is ${override.status}`,
        );
      }

      const isRaise = (await this.refreshDirection(manager, override, settings, now)) === 'RAISE';
      const requiredAction = isRaise ? 'override.apply.raise' : 'override.apply.lower';
      const decision = await this.accessService.checkAccess({
        userId: adminUser.id,
        role: adminUser.role,
        action: requiredAction,
        targetPersonId: override.personId,
      });
      if (!decision.allowed) {
        throw new ForbiddenException(
          decision.reason ?? 'Insufficient permissions to apply override',
        );
      }

      override.appliedBy = adminUser.id;
      override.appliedAt = now;

      if (isRaise) {
        override.status = 'APPLIED';
        const savedResponse = await this.writeOverrideEventAndRecompute(
          manager,
          override,
          settings,
          now,
          {
            direction: 'RAISE',
            appliedBy: adminUser.id,
          },
        );
        override.responseId = savedResponse.id;
        return overrideRepo.save(override);
      }

      // Lowering requires confirmation by a second URF_ADMIN before writing OVERRIDE event
      override.status = 'CONFIRM_NEEDED';
      return overrideRepo.save(override);
    });
  }

  async confirm(
    overrideId: string,
    adminUser: { id: string; role?: string },
    now: Date = new Date(),
  ): Promise<OverrideRequest> {
    const settings = await this.settingsService.getScoringSettings();

    return this.dataSource.transaction(async (manager) => {
      const overrideRepo = manager.getRepository(OverrideRequest);
      const override = await this.lockOverrideRequest(manager, overrideId);

      if (override.status === 'APPLIED') {
        throw new ConflictException(`Override request ${overrideId} has already been applied`);
      }

      if (override.status !== 'CONFIRM_NEEDED') {
        throw new ConflictException(
          `Override request ${overrideId} cannot be confirmed because its status is ${override.status}`,
        );
      }

      const decision = await this.accessService.checkAccess({
        userId: adminUser.id,
        role: adminUser.role,
        action: 'override.apply.lower',
        targetPersonId: override.personId,
      });
      if (!decision.allowed) {
        throw new ForbiddenException(
          decision.reason ?? 'Insufficient permissions to confirm override',
        );
      }

      if (override.appliedBy === adminUser.id) {
        throw new ForbiddenException(
          'A different URF_ADMIN must confirm a score-lowering override',
        );
      }

      const direction = await this.refreshDirection(manager, override, settings, now);

      override.status = 'APPLIED';
      override.confirmedBy = adminUser.id;
      override.confirmedAt = now;

      const savedResponse = await this.writeOverrideEventAndRecompute(
        manager,
        override,
        settings,
        now,
        {
          direction,
          appliedBy: override.appliedBy,
          confirmedBy: adminUser.id,
        },
      );
      override.responseId = savedResponse.id;

      return overrideRepo.save(override);
    });
  }

  async reject(
    overrideId: string,
    adminUser: { id: string; role?: string },
    dto?: RejectOverrideRequestDto,
  ): Promise<OverrideRequest> {
    return this.dataSource.transaction(async (manager) => {
      const overrideRepo = manager.getRepository(OverrideRequest);
      const override = await this.lockOverrideRequest(manager, overrideId);

      if (override.status === 'APPLIED' || override.status === 'REJECTED') {
        throw new ConflictException(
          `Override request ${overrideId} cannot be rejected because its status is ${override.status}`,
        );
      }

      override.status = 'REJECTED';
      override.rejectedBy = adminUser.id;
      override.rejectedReason = dto?.rejectedReason?.trim() || null;

      return overrideRepo.save(override);
    });
  }

  /**
   * Leave currentValue out for non-admins under EVIDENCE_STEP: when no view has a band yet it is
   * the stored running score, which is never shown. The shown number is in the Lens results.
   */
  async forViewer(row: OverrideRequest, viewerRole?: string): Promise<Partial<OverrideRequest>> {
    if (!(await this.settingsService.hidesRawScoresFrom(viewerRole))) {
      return row;
    }
    const visible: Partial<OverrideRequest> = { ...row };
    delete visible.currentValue;
    return visible;
  }

  async listForPerson(personId: string): Promise<OverrideRequest[]> {
    return this.dataSource.getRepository(OverrideRequest).find({
      where: { personId },
      order: { requestedAt: 'DESC' },
    });
  }
}
