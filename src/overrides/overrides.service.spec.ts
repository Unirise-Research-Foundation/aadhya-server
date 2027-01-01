import 'reflect-metadata';
import { readFileSync } from 'fs';
import { join } from 'path';
import { BadRequestException, ConflictException, ForbiddenException, Logger } from '@nestjs/common';
import type { DataSource } from 'typeorm';
import { createAccessHarness } from '../access/permissions.guard.spec';
import { INTELLIGENCE_KEYS, toLegacyIntelligenceKey } from '../constants/intelligence.constants';
import { Intelligence } from '../entities/intelligence.entity';
import { OverrideRequest } from '../entities/override-request.entity';
import { Person } from '../entities/person.entity';
import { Physical } from '../entities/physical.entity';
import { Response } from '../entities/response.entity';
import type { Role } from '../entities/role.entity';
import type { Support } from '../entities/support.entity';
import { ConsentService } from '../project-o/consent.service';
import { IdentityService } from '../project-o/identity.service';
import { ProjectOStubGuardService } from '../project-o/project-o-guard.service';
import { DEFAULT_SCORING_SETTINGS } from '../scoring';
import { ScoringRecomputeService } from '../scoring/scoring-recompute.service';
import { lensAnswers } from '../../test/lens-answers';
import type { SettingsService } from '../settings/settings.service';
import { validateTwinWorksSeedData } from '../twinworks/twinworks-seed.service';
import { TwinWorksService } from '../twinworks/twinworks.service';
import { OverridesService } from './overrides.service';

const ADMIN_1_ID = '11111111-1111-4111-8111-111111111101';
const ADMIN_2_ID = '11111111-1111-4111-8111-111111111102';
const TEACHER_ID = '22222222-2222-4222-8222-222222222201';
const STUDENT_ID = '44444444-4444-4444-8444-444444444401';

const rawTwinWorks = JSON.parse(
  readFileSync(join(process.cwd(), 'src/data/seed/TwinWorks_Seed.json'), 'utf8'),
);
const rawPhysicalDraft = JSON.parse(
  readFileSync(join(process.cwd(), 'src/data/seed/physical_minimums_draft.json'), 'utf8'),
);

function createOverridesHarness(model: 'LEGACY_SUM' | 'EVIDENCE_STEP' = 'EVIDENCE_STEP') {
  const initialIntelData: Record<string, number> = {};
  for (const key of INTELLIGENCE_KEYS) {
    initialIntelData[toLegacyIntelligenceKey(key)] = 70;
  }

  const db = {
    people: [
      {
        id: STUDENT_ID,
        name: 'Sample Student',
        username: 'P-02',
        role: 'STUDENT',
        metadata: { code: 'P-02', sample: true },
      } as unknown as Person,
    ],
    intelligences: [
      {
        id: 'intel-1',
        personId: STUDENT_ID,
        data: { ...initialIntelData },
        meta: {},
      } as Intelligence,
    ],
    physicals: [
      {
        id: 'phys-1',
        personId: STUDENT_ID,
        data: { vision: 80, movement: 80 },
        meta: {},
      } as Physical,
    ],
    responses: [] as Response[],
    overrides: [] as OverrideRequest[],
  };

  let seq = 1;
  const nextId = (prefix: string) =>
    `${prefix}-${String(seq++).padStart(4, '0')}-4000-8000-000000000000`.slice(0, 36);

  const personRepo = {
    findOne: jest.fn(async ({ where }: any) => db.people.find((p) => p.id === where.id) ?? null),
    find: jest.fn(async () => db.people),
  };

  const intelligenceRepo = {
    findOne: jest.fn(
      async ({ where }: any) => db.intelligences.find((i) => i.personId === where.personId) ?? null,
    ),
    create: jest.fn((data: Partial<Intelligence>) => ({ ...data }) as Intelligence),
    save: jest.fn(async (entity: Intelligence) => {
      const idx = db.intelligences.findIndex((i) => i.personId === entity.personId);
      if (idx >= 0) db.intelligences[idx] = entity;
      else db.intelligences.push(entity);
      return entity;
    }),
  };

  const physicalRepo = {
    findOne: jest.fn(
      async ({ where }: any) => db.physicals.find((p) => p.personId === where.personId) ?? null,
    ),
    save: jest.fn(async (entity: Physical) => entity),
  };

  const responseRepo = {
    find: jest.fn(async ({ where }: any) =>
      db.responses.filter((r) => !where?.personId || r.personId === where.personId),
    ),
    create: jest.fn((data: Partial<Response>) => ({ ...data }) as Response),
    save: jest.fn(async (entity: Response) => {
      if (!entity.id) {
        entity.id = nextId('10000000');
      }
      const idx = db.responses.findIndex((r) => r.id === entity.id);
      if (idx >= 0) db.responses[idx] = entity;
      else db.responses.push(entity);
      return entity;
    }),
  };

  const overrideRepo = {
    find: jest.fn(async ({ where }: any) =>
      db.overrides.filter((o) => o.personId === where.personId),
    ),
    create: jest.fn((data: Partial<OverrideRequest>) => ({ ...data }) as OverrideRequest),
    save: jest.fn(async (entity: OverrideRequest) => {
      if (!entity.id) {
        entity.id = nextId('20000000');
      }
      const idx = db.overrides.findIndex((o) => o.id === entity.id);
      if (idx >= 0) db.overrides[idx] = entity;
      else db.overrides.push(entity);
      return entity;
    }),
  };

  const lockCalls: Array<{ entity: unknown; mode: string }> = [];

  const createQueryBuilder = jest.fn((entityClass?: unknown) => {
    let target = entityClass;
    let paramsStore: Record<string, any> = {};
    let insertVals: any = null;

    const qb = {
      setLock: jest.fn((mode: string) => {
        lockCalls.push({ entity: target, mode });
        return qb;
      }),
      where: jest.fn((_clause: string, params: Record<string, any>) => {
        paramsStore = params;
        return qb;
      }),
      getOne: jest.fn(async () => {
        if (target === OverrideRequest) {
          return db.overrides.find((o) => o.id === paramsStore.id) ?? null;
        }
        if (target === Physical) {
          return db.physicals.find((p) => p.personId === paramsStore.personId) ?? null;
        }
        return db.intelligences.find((i) => i.personId === paramsStore.personId) ?? null;
      }),
      insert: jest.fn(() => qb),
      into: jest.fn((e: unknown) => {
        target = e;
        return qb;
      }),
      values: jest.fn((v: any) => {
        insertVals = v;
        return qb;
      }),
      orIgnore: jest.fn(() => qb),
      execute: jest.fn(async () => {
        if (
          target === Intelligence &&
          !db.intelligences.some((i) => i.personId === insertVals.personId)
        ) {
          db.intelligences.push({ id: 'intel-new', ...insertVals });
        }
        return { raw: [], identifiers: [] };
      }),
    };
    return qb;
  });

  const manager = {
    getRepository: jest.fn((entity: unknown) => {
      if (entity === Person) return personRepo;
      if (entity === Intelligence) return intelligenceRepo;
      if (entity === Physical) return physicalRepo;
      if (entity === Response) return responseRepo;
      if (entity === OverrideRequest) return overrideRepo;
      throw new Error(`Unexpected repo: ${String(entity)}`);
    }),
    createQueryBuilder,
  };

  const dataSource = {
    transaction: jest.fn(async <T>(work: (m: typeof manager) => Promise<T>) => work(manager)),
    getRepository: jest.fn((entity: unknown) => {
      if (entity === OverrideRequest) return overrideRepo;
      if (entity === Person) return personRepo;
      throw new Error(`Unexpected repo: ${String(entity)}`);
    }),
  } as unknown as DataSource;

  const settingsService = {
    hidesRawScoresFrom: jest.fn(async (role?: string) => role !== 'URF_ADMIN'),
    get: jest.fn(async (key: string) =>
      key === 'twinworks.physicalMinimums' ? rawPhysicalDraft.groups : 30,
    ),
    getScoringSettings: jest.fn(async () => ({
      ...DEFAULT_SCORING_SETTINGS,
      model,
    })),
  } as unknown as SettingsService;

  const { accessService } = createAccessHarness();
  const recomputeService = new ScoringRecomputeService(dataSource, settingsService);
  const service = new OverridesService(
    dataSource,
    settingsService,
    recomputeService,
    accessService,
  );

  // Also wire TwinWorksService onto the same in-memory DB to verify employer confirmed-only visibility
  const bundle = validateTwinWorksSeedData(rawTwinWorks, rawPhysicalDraft);
  const roles: Role[] = bundle.roles.map((r) => ({ ...r }) as Role);
  const supports: Support[] = bundle.supports.map((s) => ({ ...s }) as Support);
  const twinWorksService = new TwinWorksService(
    {
      find: jest.fn(async () => roles),
      findOne: jest.fn(async ({ where }: any) => roles.find((r) => r.id === where.id) ?? null),
    } as any,
    { find: jest.fn(async () => supports) } as any,
    personRepo as any,
    intelligenceRepo as any,
    physicalRepo as any,
    new ProjectOStubGuardService(new IdentityService(), new ConsentService()),
    settingsService,
    {
      getPhysicalResults: async () => ({ scoringModel: model, results: [] }),
      getResults: async () => ({ results: [{ band: 'GREEN' }] }),
    } as any,
  );

  return { db, service, twinWorksService, lockCalls };
}

describe('OverridesService workflow (E2: raise, lower, dual-admin confirm, double-apply, employer visibility)', () => {
  beforeEach(() => {
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('takes currentValue from the shown average, not from the stored running score', async () => {
    const { db, service } = createOverridesHarness();
    db.responses.push(
      ...lensAnswers('TEACHER', TEACHER_ID, 'mus', [1, 1, 1, 1, 1, 1, 2, 2]).map((r) => ({
        ...r,
        personId: STUDENT_ID,
      })),
    );
    // 75 is above the stored 70 but below the shown 77.3, so it is a lowering
    const request = await service.createRequest(
      { personId: STUDENT_ID, intelligence: 'mus', requestedValue: 75, reason: 'Check' },
      TEACHER_ID,
      new Date('2026-12-17T00:00:00Z'),
    );
    expect(request.currentValue).toBe(77.3);
    const applied = await service.apply(request.id, { id: ADMIN_1_ID, role: 'URF_ADMIN' });
    expect(applied.status).toBe('CONFIRM_NEEDED');
  });

  it('shows currentValue to URF_ADMIN only', async () => {
    const { service } = createOverridesHarness();
    const row = { id: 'o1', currentValue: 70, requestedValue: 80 } as OverrideRequest;
    await expect(service.forViewer(row, 'TEACHER')).resolves.toEqual({
      id: 'o1',
      requestedValue: 80,
    });
    await expect(service.forViewer(row, 'URF_ADMIN')).resolves.toEqual(row);
  });

  it('requires a non-empty reason and valid finite requestedValue within [floor, cap]', async () => {
    const { service } = createOverridesHarness();

    await expect(
      service.createRequest(
        { personId: STUDENT_ID, intelligence: 'spa', requestedValue: 85, reason: '   ' },
        TEACHER_ID,
      ),
    ).rejects.toThrow(BadRequestException);

    await expect(
      service.createRequest(
        { personId: STUDENT_ID, intelligence: 'spa', requestedValue: 99, reason: 'Above cap' },
        TEACHER_ID,
      ),
    ).rejects.toThrow(BadRequestException);

    await expect(
      service.createRequest(
        { personId: STUDENT_ID, intelligence: 'spa', requestedValue: 70, reason: 'No change' },
        TEACHER_ID,
      ),
    ).rejects.toThrow(BadRequestException);
  });

  it('prevents a TEACHER from applying or confirming an override directly', async () => {
    const { db, service } = createOverridesHarness();
    const req = await service.createRequest(
      {
        personId: STUDENT_ID,
        intelligence: 'spa',
        requestedValue: 85,
        reason: 'Demonstrated strong spatial work across projects',
      },
      TEACHER_ID,
    );

    expect(req.status).toBe('PENDING');
    expect(db.responses).toHaveLength(0);
    expect(db.intelligences[0].data.SPATIAL).toBe(70);

    await expect(service.apply(req.id, { id: TEACHER_ID, role: 'TEACHER' })).rejects.toThrow(
      ForbiddenException,
    );
    expect(db.responses).toHaveLength(0);
    expect(db.intelligences[0].data.SPATIAL).toBe(70);
  });

  it('applies a raise override immediately on single URF_ADMIN apply, writes OVERRIDE event, recomputes, and rejects double-apply with 409', async () => {
    const { db, service, lockCalls } = createOverridesHarness();
    const t0 = new Date('2026-12-10T10:00:00Z');
    const t1 = new Date('2026-12-10T11:00:00Z');

    const req = await service.createRequest(
      {
        personId: STUDENT_ID,
        intelligence: 'spa',
        requestedValue: 85,
        reason: 'Portfolio verification by URF panel',
      },
      TEACHER_ID,
      t0,
    );

    const applied = await service.apply(req.id, { id: ADMIN_1_ID, role: 'URF_ADMIN' }, t1);

    expect(applied.status).toBe('APPLIED');
    expect(applied.appliedBy).toBe(ADMIN_1_ID);
    expect(applied.appliedAt).toEqual(t1);
    expect(applied.responseId).toBeTruthy();
    expect(
      lockCalls.some((l) => l.entity === OverrideRequest && l.mode === 'pessimistic_write'),
    ).toBe(true);

    expect(db.responses).toHaveLength(1);
    expect(db.responses[0].kind).toBe('OVERRIDE');
    expect(db.responses[0].source).toBe('OVERRIDE');
    expect(db.responses[0].setValue).toBe(85);
    expect(db.intelligences[0].data.SPATIAL).toBe(85);

    // Double-apply must fail with 409 ConflictException
    await expect(service.apply(req.id, { id: ADMIN_1_ID, role: 'URF_ADMIN' })).rejects.toThrow(
      ConflictException,
    );
    expect(db.responses).toHaveLength(1);
  });

  it('requires a DIFFERENT URF_ADMIN to confirm a lowering override, keeps score hidden from employers until confirmed, and blocks double-apply/confirm', async () => {
    const { db, service, twinWorksService } = createOverridesHarness();
    const t0 = new Date('2026-12-10T10:00:00Z');
    const t1 = new Date('2026-12-10T11:00:00Z');
    const t2 = new Date('2026-12-10T12:00:00Z');

    // Baseline rehearsal before override (all intelligences at 70)
    const beforeRehearsal = await twinWorksService.rehearse(
      { personId: STUDENT_ID, roleId: 'R01', supports: [] },
      { viewerRole: 'EMPLOYER' },
    );

    const req = await service.createRequest(
      {
        personId: STUDENT_ID,
        intelligence: 'spa',
        requestedValue: 30,
        reason: 'Re-evaluation after calibration audit',
      },
      TEACHER_ID,
      t0,
    );

    // First admin applies lowering override -> CONFIRM_NEEDED, NO OVERRIDE event written yet
    const pendingConfirm = await service.apply(req.id, { id: ADMIN_1_ID, role: 'URF_ADMIN' }, t1);
    expect(pendingConfirm.status).toBe('CONFIRM_NEEDED');
    expect(pendingConfirm.appliedBy).toBe(ADMIN_1_ID);
    expect(pendingConfirm.confirmedBy).toBeNull();
    expect(db.responses).toHaveLength(0);
    expect(db.intelligences[0].data.SPATIAL).toBe(70);

    // Employer still sees ONLY the confirmed score (70), NOT the unconfirmed 30
    const duringConfirmRehearsal = await twinWorksService.rehearse(
      { personId: STUDENT_ID, roleId: 'R01', supports: [] },
      { viewerRole: 'EMPLOYER' },
    );
    expect(duringConfirmRehearsal.match).toBe(beforeRehearsal.match);

    // Re-applying while CONFIRM_NEEDED -> 409
    await expect(service.apply(req.id, { id: ADMIN_2_ID, role: 'URF_ADMIN' })).rejects.toThrow(
      ConflictException,
    );

    // Same admin confirming own apply -> 403 ForbiddenException
    await expect(service.confirm(req.id, { id: ADMIN_1_ID, role: 'URF_ADMIN' })).rejects.toThrow(
      ForbiddenException,
    );
    expect(db.responses).toHaveLength(0);

    // Second (different) URF_ADMIN confirms -> APPLIED, writes OVERRIDE event, recomputes score to 30
    const confirmed = await service.confirm(req.id, { id: ADMIN_2_ID, role: 'URF_ADMIN' }, t2);
    expect(confirmed.status).toBe('APPLIED');
    expect(confirmed.appliedBy).toBe(ADMIN_1_ID);
    expect(confirmed.confirmedBy).toBe(ADMIN_2_ID);
    expect(confirmed.confirmedAt).toEqual(t2);
    expect(db.responses).toHaveLength(1);
    expect(db.responses[0].kind).toBe('OVERRIDE');
    expect(db.responses[0].setValue).toBe(30);
    expect(db.intelligences[0].data.SPATIAL).toBe(30);

    // Employer now sees the confirmed lowered score
    const afterConfirmRehearsal = await twinWorksService.rehearse(
      { personId: STUDENT_ID, roleId: 'R01', supports: [] },
      { viewerRole: 'EMPLOYER' },
    );
    expect(afterConfirmRehearsal.match).toBeLessThan(beforeRehearsal.match);
    expect(afterConfirmRehearsal.consentScope).toBe('SHOWING_TO_EMPLOYERS');
    expect(afterConfirmRehearsal.confirmedValuesOnly).toBe(true);

    // Double-confirm -> 409 ConflictException
    await expect(service.confirm(req.id, { id: ADMIN_2_ID, role: 'URF_ADMIN' })).rejects.toThrow(
      ConflictException,
    );
    expect(db.responses).toHaveLength(1);
  });

  it('needs a second URF_ADMIN when the score rose above the requested value after the request', async () => {
    const { db, service } = createOverridesHarness();
    const req = await service.createRequest(
      { personId: STUDENT_ID, intelligence: 'mus', requestedValue: 75, reason: 'Check' },
      TEACHER_ID,
    );
    expect(req.currentValue).toBe(70);
    db.responses.push(
      ...lensAnswers('TEACHER', TEACHER_ID, 'mus', [1, 1, 1, 1, 1, 1, 2, 2]).map((r) => ({
        ...r,
        personId: STUDENT_ID,
      })),
    );
    const answers = db.responses.length;

    const applied = await service.apply(req.id, { id: ADMIN_1_ID, role: 'URF_ADMIN' });
    expect(applied.status).toBe('CONFIRM_NEEDED');
    expect(applied.currentValue).toBe(77.3);
    expect(db.responses).toHaveLength(answers);

    await service.confirm(req.id, { id: ADMIN_2_ID, role: 'URF_ADMIN' });
    expect(db.responses.at(-1)).toMatchObject({
      kind: 'OVERRIDE',
      previousScore: 77.3,
      metadata: { direction: 'LOWER' },
    });
  });

  it('checks the score again at confirm', async () => {
    const { db, service, lockCalls } = createOverridesHarness();
    const req = await service.createRequest(
      { personId: STUDENT_ID, intelligence: 'spa', requestedValue: 60, reason: 'Check' },
      TEACHER_ID,
    );
    await service.apply(req.id, { id: ADMIN_1_ID, role: 'URF_ADMIN' });

    db.intelligences[0].data.SPATIAL = 60;
    await expect(service.confirm(req.id, { id: ADMIN_2_ID, role: 'URF_ADMIN' })).rejects.toThrow(
      BadRequestException,
    );
    expect(db.responses).toHaveLength(0);

    db.intelligences[0].data.SPATIAL = 55;
    await service.confirm(req.id, { id: ADMIN_2_ID, role: 'URF_ADMIN' });
    expect(db.responses[0]).toMatchObject({ previousScore: 55, metadata: { direction: 'RAISE' } });
    expect(lockCalls.some((l) => l.entity === Intelligence)).toBe(true);
  });

  it('reads the current score under its old name while the old scoring is on', async () => {
    const { db, service } = createOverridesHarness('LEGACY_SUM');
    db.intelligences[0].data = { spatial: 85 };
    const req = await service.createRequest(
      { personId: STUDENT_ID, intelligence: 'spa', requestedValue: 60, reason: 'Check' },
      TEACHER_ID,
    );
    const applied = await service.apply(req.id, { id: ADMIN_1_ID, role: 'URF_ADMIN' });
    expect(applied).toMatchObject({ currentValue: 85, status: 'CONFIRM_NEEDED' });
    expect(db.responses).toHaveLength(0);
  });

  it('writes the change under the old name too while the old scoring is on', async () => {
    const { db, service } = createOverridesHarness('LEGACY_SUM');
    // SPATIAL is left over from the new scoring; people see 55
    db.intelligences[0].data = { SPATIAL: 90, spatial: 55, musical: 61 };
    const raise = async () => {
      const req = await service.createRequest(
        { personId: STUDENT_ID, intelligence: 'spa', requestedValue: 80, reason: 'Check' },
        TEACHER_ID,
      );
      return service.apply(req.id, { id: ADMIN_1_ID, role: 'URF_ADMIN' });
    };
    expect(await raise()).toMatchObject({ currentValue: 55, status: 'APPLIED' });
    expect(db.intelligences[0].data).toEqual({ SPATIAL: 80, spatial: 80, musical: 61 });

    // Without a score record, the other scores start under the old names, where old answers go
    db.intelligences.length = 0;
    await raise();
    expect(db.intelligences[0].data).toMatchObject({ spatial: 80, musical: 50 });
    expect(db.intelligences[0].data).not.toHaveProperty('SPATIAL');
  });

  it('supports rejecting PENDING or CONFIRM_NEEDED requests and prevents rejecting APPLIED requests', async () => {
    const { db, service } = createOverridesHarness();
    const req = await service.createRequest(
      {
        personId: STUDENT_ID,
        intelligence: 'mus',
        requestedValue: 40,
        reason: 'Initial draft request',
      },
      TEACHER_ID,
    );

    await service.apply(req.id, { id: ADMIN_1_ID, role: 'URF_ADMIN' });
    const rejected = await service.reject(
      req.id,
      { id: ADMIN_2_ID, role: 'URF_ADMIN' },
      { rejectedReason: 'Insufficient supporting evidence' },
    );

    expect(rejected.status).toBe('REJECTED');
    expect(rejected.rejectedBy).toBe(ADMIN_2_ID);
    expect(rejected.rejectedReason).toBe('Insufficient supporting evidence');
    expect(db.responses).toHaveLength(0);
    expect(db.intelligences[0].data.MUSICAL).toBe(70);

    await expect(service.reject(req.id, { id: ADMIN_2_ID, role: 'URF_ADMIN' })).rejects.toThrow(
      ConflictException,
    );
  });
});
