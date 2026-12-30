import { Reflector } from '@nestjs/core';
import { ConflictException, Logger, type ExecutionContext } from '@nestjs/common';
import type { DataSource } from 'typeorm';
import { RolesGuard } from '../auth/roles.guard';
import { Intelligence } from '../entities/intelligence.entity';
import { Person } from '../entities/person.entity';
import { Physical } from '../entities/physical.entity';
import { Response } from '../entities/response.entity';
import { Visit } from '../entities/visit.entity';
import type { SettingsService } from '../settings/settings.service';
import { DEFAULT_SCORING_SETTINGS } from './constants';
import { ScoringController } from './scoring.controller';
import { ScoringRecomputeService, toRecomputeEvent } from './scoring-recompute.service';

const round1 = (value: number): number => Math.round(value * 10) / 10;

describe('ScoringRecomputeService & ScoringController', () => {
  it.each([
    [null, undefined],
    ['', undefined],
    [' ', undefined],
    [0, 0],
    [0.57, 0.57],
    ['0.57', 0.57],
  ])('reads an import weight of %p as %p', (alpha, expected) => {
    const response = { id: 'r', source: 'IMPORT', kind: 'ANSWER', target: 80, strength: 1 };
    const event = toRecomputeEvent(
      { ...response, metadata: { alpha }, createdAt: new Date() } as unknown as Response,
      DEFAULT_SCORING_SETTINGS,
    );
    expect(event?.alpha).toBe(expected);
  });

  it('goes on with the next person when one recalculation fails, and names the one that failed', async () => {
    const log = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    const service = new ScoringRecomputeService(
      {
        getRepository: () => ({ find: async () => [{ id: 'a' }, { id: 'b' }, { id: 'c' }] }),
      } as any,
      {
        getScoringSettings: async () => ({ ...DEFAULT_SCORING_SETTINGS, model: 'EVIDENCE_STEP' }),
      } as any,
    );
    jest.spyOn(service, 'recomputePerson').mockImplementation(async (id) => {
      if (id === 'b') throw new RangeError('bad event');
      return {} as any;
    });

    await expect(service.recomputeAll()).resolves.toEqual({
      recomputedCount: 2,
      personIds: ['a', 'c'],
      failedPersonIds: ['b'],
    });
    expect(log).toHaveBeenCalledTimes(1);
    log.mockRestore();
  });

  it('recomputes a person from visit history including OVERRIDE resets and writes scores + meta inside a locked transaction', async () => {
    const personId = 'person-1';
    const people: Person[] = [{ id: personId } as Person];
    const intelligences: Intelligence[] = [];
    const physicals: Physical[] = [];

    const visit1 = { id: 'v1', visitDate: new Date('2026-06-01T10:00:00Z') } as Visit;
    const visit2 = { id: 'v2', visitDate: new Date('2026-08-01T10:00:00Z') } as Visit;

    const responses: Response[] = [
      // 8 x code 1 in visit 1 -> 78.5
      ...Array.from({ length: 8 }, (_, idx) => ({
        id: `r-v1-${idx}`,
        personId,
        visitId: visit1.id,
        visit: visit1,
        domain: 'intelligence',
        attribute: 'musical',
        source: 'LENS',
        kind: 'ANSWER' as const,
        answerCode: 1,
        target: 100,
        strength: 1,
        imported: false,
        createdAt: visit1.visitDate,
      })),
      // OVERRIDE reset to 40 on 2026-07-01
      {
        id: 'r-ov-1',
        personId,
        visitId: null,
        visit: null,
        domain: 'intelligence',
        attribute: 'musical',
        source: 'OVERRIDE',
        kind: 'OVERRIDE' as const,
        setValue: 40,
        imported: false,
        createdAt: new Date('2026-07-01T10:00:00Z'),
      },
      // Single code 1 in visit 2 -> 40 + 0.1 * (100 - 40) = 46.0
      {
        id: 'r-v2-1',
        personId,
        visitId: visit2.id,
        visit: visit2,
        domain: 'intelligence',
        attribute: 'musical',
        source: 'LENS',
        kind: 'ANSWER' as const,
        answerCode: 1,
        target: 100,
        strength: 1,
        imported: false,
        createdAt: visit2.visitDate,
      },
    ] as unknown as Response[];

    const lockCalls: string[] = [];

    const personRepo = {
      findOne: jest.fn(async ({ where }: any) => people.find((p) => p.id === where.id) ?? null),
      find: jest.fn(async () => people),
    };
    const responseRepo = {
      find: jest.fn(async ({ where }: any) =>
        responses.filter((r) => r.personId === where.personId),
      ),
    };
    const intelligenceRepo = {
      save: jest.fn(async (entity: Intelligence) => {
        const idx = intelligences.findIndex((i) => i.personId === entity.personId);
        if (idx >= 0) intelligences[idx] = entity;
        else intelligences.push(entity);
        return entity;
      }),
    };
    const physicalRepo = {
      save: jest.fn(async (entity: Physical) => entity),
    };

    const createQueryBuilder = jest.fn((entityClass?: unknown) => {
      let target = entityClass;
      let pId = '';
      let values: any = null;
      const qb = {
        setLock: jest.fn((mode: string) => {
          lockCalls.push(mode);
          return qb;
        }),
        where: jest.fn((_c: string, params: { personId: string }) => {
          pId = params.personId;
          return qb;
        }),
        getOne: jest.fn(async () => {
          const arr = target === Physical ? physicals : intelligences;
          return arr.find((row) => row.personId === pId) ?? null;
        }),
        insert: jest.fn(() => qb),
        into: jest.fn((e: unknown) => {
          target = e;
          return qb;
        }),
        values: jest.fn((v: any) => {
          values = v;
          return qb;
        }),
        orIgnore: jest.fn(() => qb),
        execute: jest.fn(async () => {
          if (
            target === Intelligence &&
            !intelligences.some((i) => i.personId === values.personId)
          ) {
            intelligences.push({ id: 'intel-1', ...values });
          }
          return { raw: [], identifiers: [] };
        }),
      };
      return qb;
    });

    const manager = {
      getRepository: jest.fn((e: unknown) => {
        if (e === Person) return personRepo;
        if (e === Response) return responseRepo;
        if (e === Intelligence) return intelligenceRepo;
        if (e === Physical) return physicalRepo;
        throw new Error(`Unexpected repo ${String(e)}`);
      }),
      createQueryBuilder,
    };

    const dataSource = {
      transaction: jest.fn(async <T>(work: (m: typeof manager) => Promise<T>) => work(manager)),
      getRepository: jest.fn((e: unknown) => {
        if (e === Person) return personRepo;
        throw new Error(`Unexpected repo ${String(e)}`);
      }),
    } as unknown as DataSource;

    const settingsService = {
      getScoringSettings: jest.fn(async () => ({
        ...DEFAULT_SCORING_SETTINGS,
        model: 'EVIDENCE_STEP' as const,
      })),
    } as unknown as SettingsService;

    const service = new ScoringRecomputeService(dataSource, settingsService);
    const now = new Date('2026-12-17T00:00:00Z');
    const result = await service.recomputePerson(personId, now);

    expect(round1(result.intelligence.data.MUSICAL)).toBe(46.0);
    expect(result.intelligence.meta.MUSICAL.clearCount12m).toBe(9);
    expect(result.intelligence.meta.MUSICAL.band).toBe('LIGHT_RED');
    expect(result.intelligence.meta.MUSICAL.reCheckDue).toBe(false);
    expect(result.intelligence.data.SPATIAL).toBe(50);
    expect(result.intelligence.meta.SPATIAL.band).toBe('UNDER_RESEARCH');
    expect(lockCalls).toContain('pessimistic_write');

    const allResult = await service.recomputeAll(now);
    expect(allResult).toEqual({ recomputedCount: 1, personIds: [personId] });
  });

  it('applies unequal respondentWeight across LENS and SESSION FACILITATOR events during recompute', async () => {
    const personId = 'person-weights';
    const visitMixed = { id: 'v-mixed', visitDate: new Date('2026-12-10T10:00:00Z') } as Visit;
    const intelligences: Intelligence[] = [];
    const responses: Response[] = [
      {
        id: 'r-t',
        personId,
        visitId: visitMixed.id,
        visit: visitMixed,
        domain: 'intelligence',
        attribute: 'musical',
        source: 'LENS',
        respondentRole: 'TEACHER',
        kind: 'ANSWER' as const,
        answerCode: 1,
        target: 100,
        strength: 1,
        imported: false,
        createdAt: visitMixed.visitDate,
      },
      {
        id: 'r-p',
        personId,
        visitId: visitMixed.id,
        visit: visitMixed,
        domain: 'intelligence',
        attribute: 'musical',
        source: 'LENS',
        respondentRole: 'PARENT',
        kind: 'ANSWER' as const,
        answerCode: 4,
        target: 0,
        strength: 0.75,
        imported: false,
        createdAt: visitMixed.visitDate,
      },
      {
        id: 'r-s',
        personId,
        visitId: visitMixed.id,
        visit: visitMixed,
        domain: 'intelligence',
        attribute: 'musical',
        source: 'LENS',
        respondentRole: 'STUDENT',
        kind: 'ANSWER' as const,
        answerCode: 2,
        target: 100,
        strength: 0.75,
        imported: false,
        createdAt: visitMixed.visitDate,
      },
      {
        id: 'r-f',
        personId,
        visitId: visitMixed.id,
        visit: visitMixed,
        domain: 'intelligence',
        attribute: 'musical',
        source: 'SESSION',
        respondentRole: 'FACILITATOR',
        profileHidden: true,
        kind: 'ANSWER' as const,
        answerCode: 3,
        target: 100,
        strength: 1,
        metadata: { roleWeight: null },
        imported: false,
        createdAt: visitMixed.visitDate,
      },
    ] as unknown as Response[];

    const personRepo = {
      findOne: jest.fn(async () => ({ id: personId }) as Person),
    };
    const responseRepo = {
      find: jest.fn(async () => responses),
    };
    const intelligenceRepo = {
      save: jest.fn(async (entity: Intelligence) => {
        const idx = intelligences.findIndex((i) => i.personId === entity.personId);
        if (idx >= 0) intelligences[idx] = entity;
        else intelligences.push(entity);
        return entity;
      }),
    };
    const createQueryBuilder = jest.fn((entityClass?: unknown) => {
      let target = entityClass;
      let values: any = null;
      const qb = {
        setLock: jest.fn(() => qb),
        where: jest.fn(() => qb),
        getOne: jest.fn(async () =>
          target === Physical ? null : (intelligences.find((i) => i.personId === personId) ?? null),
        ),
        insert: jest.fn(() => qb),
        into: jest.fn((e: unknown) => {
          target = e;
          return qb;
        }),
        values: jest.fn((v: any) => {
          values = v;
          return qb;
        }),
        orIgnore: jest.fn(() => qb),
        execute: jest.fn(async () => {
          if (target === Intelligence && intelligences.length === 0) {
            intelligences.push({ id: 'intel-w', ...values });
          }
          return { raw: [], identifiers: [] };
        }),
      };
      return qb;
    });
    const manager = {
      getRepository: jest.fn((e: unknown) => {
        if (e === Person) return personRepo;
        if (e === Response) return responseRepo;
        if (e === Intelligence) return intelligenceRepo;
        throw new Error(`Unexpected repo ${String(e)}`);
      }),
      createQueryBuilder,
    };
    const dataSource = {
      transaction: jest.fn(async <T>(work: (m: typeof manager) => Promise<T>) => work(manager)),
    } as unknown as DataSource;

    const settingsService = {
      getScoringSettings: jest.fn(async () => ({
        ...DEFAULT_SCORING_SETTINGS,
        model: 'EVIDENCE_STEP' as const,
        respondentWeight: {
          TEACHER: 1.5,
          PARENT: 0.5,
          FACILITATOR: 1.2,
          STUDENT: 0.8,
        },
      })),
    } as unknown as SettingsService;

    const service = new ScoringRecomputeService(dataSource, settingsService);
    const result = await service.recomputePerson(personId, new Date('2026-12-17T00:00:00Z'));

    // Exact hand-computed value for TEACHER=1.5(code1), PARENT=0.5(code4), STUDENT=0.8(code2), FACILITATOR=1.2(obs3)
    const expected = 50 + (1 - 0.85 * 0.9625 * 0.94 * 0.88) * (330 / 3.675 - 50);
    expect(result.intelligence.data.MUSICAL).toBeCloseTo(expected, 10);
    expect(result.intelligence.meta.MUSICAL.clearCount12m).toBe(4);
    expect(result.intelligence.meta.MUSICAL.band).toBe('UNDER_RESEARCH');
  });

  it('refuses to recompute one or all people while the old scoring is on, and touches no data', async () => {
    const dataSource = { transaction: jest.fn(), getRepository: jest.fn() };
    const controller = new ScoringController(
      new ScoringRecomputeService(
        dataSource as unknown as DataSource,
        {
          getScoringSettings: jest.fn(async () => ({
            ...DEFAULT_SCORING_SETTINGS,
            model: 'LEGACY_SUM' as const,
          })),
        } as unknown as SettingsService,
      ),
    );

    await expect(controller.recomputePerson('person-1')).rejects.toThrow(ConflictException);
    await expect(controller.recomputeAll()).rejects.toThrow(/EVIDENCE_STEP/);
    expect(dataSource.transaction).not.toHaveBeenCalled();
    expect(dataSource.getRepository).not.toHaveBeenCalled();
  });

  it('restricts ScoringController endpoints to URF_ADMIN via RolesGuard', () => {
    const guard = new RolesGuard(new Reflector());
    const makeCtx = (role: string): ExecutionContext =>
      ({
        getHandler: () => ScoringController.prototype.recomputeAll,
        getClass: () => ScoringController,
        switchToHttp: () => ({
          getRequest: () => ({ user: { id: 'u1', role } }),
        }),
      }) as unknown as ExecutionContext;

    expect(guard.canActivate(makeCtx('URF_ADMIN'))).toBe(true);
    expect(guard.canActivate(makeCtx('TEACHER'))).toBe(false);
    expect(guard.canActivate(makeCtx('PARENT'))).toBe(false);
    expect(guard.canActivate(makeCtx('user'))).toBe(false);
  });
});
