import 'reflect-metadata';
import { readFileSync } from 'fs';
import { join } from 'path';
import { ForbiddenException, Logger, type ExecutionContext } from '@nestjs/common';
import { lensAnswers } from '../../test/lens-answers';
import { createAccessHarness } from '../access/permissions.guard.spec';
import { INTELLIGENCE_KEYS, toLegacyIntelligenceKey } from '../constants/intelligence.constants';
import type { Person } from '../entities/person.entity';
import type { Physical } from '../entities/physical.entity';
import type { Role } from '../entities/role.entity';
import type { Support } from '../entities/support.entity';
import { LensController } from '../lens/lens.controller';
import { LensService } from '../lens/lens.service';
import { IdentityService } from '../project-o/identity.service';
import { ProjectOStubGuardService } from '../project-o/project-o-guard.service';
import { DEFAULT_SCORING_SETTINGS } from '../scoring';
import type { SettingsService } from '../settings/settings.service';
import { TwinWorksController } from '../twinworks/twinworks.controller';
import { validateTwinWorksSeedData } from '../twinworks/twinworks-seed.service';
import { TwinWorksService } from '../twinworks/twinworks.service';
import { PlanController } from './plan.controller';
import { PlanService } from './plan.service';

const TEACHER_LINKED_ID = '22222222-2222-4222-8222-222222222201';
const TEACHER_UNLINKED_ID = '22222222-2222-4222-8222-222222222202';
const PARENT_LINKED_ID = '33333333-3333-4333-8333-333333333301';
const PARENT_UNLINKED_ID = '33333333-3333-4333-8333-333333333302';
const STUDENT_ID = '44444444-4444-4444-8444-444444444401';
const EMPLOYER_ID = '55555555-5555-4555-8555-555555555501';

const rawTwinWorks = JSON.parse(
  readFileSync(join(process.cwd(), 'src/data/seed/TwinWorks_Seed.json'), 'utf8'),
);
const rawPhysicalDraft = JSON.parse(
  readFileSync(join(process.cwd(), 'src/data/seed/physical_minimums_draft.json'), 'utf8'),
);

function makeCtx(
  controller: any,
  handler: (...args: any[]) => unknown,
  req: any,
): ExecutionContext {
  return {
    getHandler: () => handler,
    getClass: () => controller,
    switchToHttp: () => ({
      getRequest: () => ({ params: {}, body: {}, query: {}, ...req }),
    }),
  } as unknown as ExecutionContext;
}

const now = new Date('2026-12-17T00:00:00Z');

function buildLensService(
  model: 'LEGACY_SUM' | 'EVIDENCE_STEP' = 'EVIDENCE_STEP',
  physical: Partial<Physical> | null = null,
) {
  const responses = [
    ...lensAnswers('TEACHER', TEACHER_LINKED_ID, 'spa', Array(8).fill(1)),
    ...lensAnswers('PARENT', PARENT_LINKED_ID, 'spa', Array(8).fill(4)),
    ...lensAnswers('TEACHER', TEACHER_LINKED_ID, 'kin', [1, 1, 1, 1, 1, 1, 2, 2]),
    ...lensAnswers('TEACHER', TEACHER_LINKED_ID, 'log', Array(8).fill(2), '2026-01-01T00:00:00Z'),
    ...lensAnswers('TEACHER', TEACHER_LINKED_ID, 'mus', [1, 1]), // too few answers for a band
    // The answers behind the stored physical counts
    ...Object.entries(physical?.meta ?? {}).flatMap(([attribute, { clearCount12m }]) =>
      lensAnswers('TEACHER', TEACHER_LINKED_ID, 'spa', Array(clearCount12m).fill(1)).map((r) => ({
        ...r,
        domain: 'physical',
        attribute,
      })),
    ),
  ];
  const settingsService = {
    get: jest.fn(async () => 30),
    getScoringSettings: jest.fn(async () => ({
      ...DEFAULT_SCORING_SETTINGS,
      model,
    })),
  } as unknown as SettingsService;

  return new LensService(
    { findOne: jest.fn() } as any,
    { find: jest.fn() } as any,
    { find: jest.fn(async () => responses) } as any,
    { findOne: jest.fn() } as any,
    settingsService,
    { findOne: jest.fn(async () => physical) } as any,
  );
}

describe('E3: Lens results, Living Plan, and Employer consent-scoped rehearsal read', () => {
  beforeEach(() => {
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  describe('GET /lens/:personId/results', () => {
    it('allows linked TEACHER, linked FACILITATOR, linked PARENT and the student; denies EMPLOYER and unlinked users with 403', async () => {
      const { guard } = createAccessHarness();

      for (const denied of [
        { id: TEACHER_UNLINKED_ID, role: 'FACILITATOR' },
        { id: PARENT_UNLINKED_ID, role: 'PARENT' },
        { id: TEACHER_UNLINKED_ID, role: 'STUDENT' },
        { id: EMPLOYER_ID, role: 'EMPLOYER' },
        { id: TEACHER_UNLINKED_ID, role: 'TEACHER' },
      ]) {
        await expect(
          guard.canActivate(
            makeCtx(LensController, LensController.prototype.getResults, {
              user: denied,
              params: { personId: STUDENT_ID },
            }),
          ),
        ).rejects.toThrow(ForbiddenException);
      }

      for (const allowed of [
        { id: TEACHER_LINKED_ID, role: 'FACILITATOR' },
        { id: TEACHER_LINKED_ID, role: 'TEACHER' },
        { id: PARENT_LINKED_ID, role: 'PARENT' },
        { id: STUDENT_ID, role: 'STUDENT' },
      ]) {
        await expect(
          guard.canActivate(
            makeCtx(LensController, LensController.prototype.getResults, {
              user: allowed,
              params: { personId: STUDENT_ID },
            }),
          ),
        ).resolves.toBe(true);
      }
    });

    it.each(['TEACHER', 'FACILITATOR'])(
      'gives a %s number, band, views and flag, but no number while under research',
      async (viewerRole) => {
        const { results } = await buildLensService().getResults(STUDENT_ID, { viewerRole, now });
        const byKey = Object.fromEntries(results.map((r) => [r.key, r]));

        expect(results).toHaveLength(8);
        expect(byKey.kin).toMatchObject({ score: 77.3, band: 'GREEN', viewsDiffer: false });
        expect(byKey.spa.viewsDiffer).toBe(true);
        expect(byKey.spa.views?.map((v) => v.respondentRole)).toEqual(['TEACHER', 'PARENT']);
        expect(byKey.log.reCheckDue).toBe(true);
        expect(byKey.mus).toMatchObject({ band: 'UNDER_RESEARCH', score: null, top3: false });
        expect(byKey.mus.views?.[0].score).toBeNull();
        expect(results.filter((r) => r.top3).map((r) => r.key)).toEqual(['spa', 'kin', 'log']);
      },
    );

    it('shows URF_ADMIN the numbers of views that are still under research', async () => {
      const { results } = await buildLensService().getResults(STUDENT_ID, {
        viewerRole: 'URF_ADMIN',
        now,
      });
      const musical = results.find((r) => r.key === 'mus');
      expect(musical?.score).toBeNull();
      expect(musical?.views?.[0].score).toBeGreaterThan(50);
    });

    it.each(['PARENT', 'STUDENT'])('gives a %s bands only', async (viewerRole) => {
      const { results } = await buildLensService().getResults(STUDENT_ID, { viewerRole, now });
      expect(results.find((r) => r.key === 'kin')?.band).toBe('GREEN');
      for (const entry of results) {
        expect(Object.values(entry).some((value) => typeof value === 'number')).toBe(false);
        expect(entry).not.toHaveProperty('views');
        expect(entry).not.toHaveProperty('viewsDiffer');
      }
    });
  });

  describe('GET /lens/:personId/physical', () => {
    const meta = (clearCount12m: number) => ({
      clearCount12m,
      lastEvidenceAt: '2026-12-01T00:00:00Z',
      band: 'GREEN' as const,
      reCheckDue: false,
    });
    const physical = {
      personId: STUDENT_ID,
      data: { vision: 70, hearing: 29.9, movement: 90, smell: 80 },
      meta: { vision: meta(5), hearing: meta(9), movement: meta(4), smell: meta(9) },
    } as unknown as Physical;
    const read = async (viewerRole: string, model?: 'LEGACY_SUM' | 'EVIDENCE_STEP') => {
      const { results } = await buildLensService(model, physical).getPhysicalResults(STUDENT_ID, {
        viewerRole,
        now,
      });
      return Object.fromEntries(results.map((r) => [r.attribute, r]));
    };
    const mayRead = (id: string, role: string) =>
      createAccessHarness().guard.canActivate(
        makeCtx(LensController, LensController.prototype.getPhysicalResults, {
          user: { id, role },
          params: { personId: STUDENT_ID },
        }),
      );

    it.each([
      ['linked TEACHER', TEACHER_LINKED_ID, 'TEACHER'],
      ['linked FACILITATOR', TEACHER_LINKED_ID, 'FACILITATOR'],
      ['linked PARENT', PARENT_LINKED_ID, 'PARENT'],
      ['STUDENT about themselves', STUDENT_ID, 'STUDENT'],
      ['URF_ADMIN', EMPLOYER_ID, 'URF_ADMIN'],
    ])('lets a %s in', async (_who, id, role) => {
      await expect(mayRead(id, role)).resolves.toBe(true);
    });

    it.each([
      ['TEACHER who is not linked', TEACHER_UNLINKED_ID, 'TEACHER'],
      ['FACILITATOR who is not linked', TEACHER_UNLINKED_ID, 'FACILITATOR'],
      ['PARENT who is not linked', PARENT_UNLINKED_ID, 'PARENT'],
      ['STUDENT about someone else', TEACHER_UNLINKED_ID, 'STUDENT'],
      ['EMPLOYER', EMPLOYER_ID, 'EMPLOYER'],
    ])('refuses a %s', async (_who, id, role) => {
      await expect(mayRead(id, role)).rejects.toThrow(ForbiddenException);
    });

    it('gives URF_ADMIN the number and band of every attribute', async () => {
      const byKey = await read('URF_ADMIN');
      expect(Object.keys(byKey)).toHaveLength(7);
      expect(byKey.vision).toMatchObject({ score: 70, band: 'GREEN' });
      expect(byKey.hearing).toMatchObject({ score: 29.9, band: 'RED' });
      expect(byKey.movement).toMatchObject({ score: 90, band: 'UNDER_RESEARCH' });
    });

    it('drops a physical band once its answers are older than 12 months, without a new answer', async () => {
      const bandOn = async (date: string) => {
        const { results } = await buildLensService('EVIDENCE_STEP', physical).getPhysicalResults(
          STUDENT_ID,
          { viewerRole: 'TEACHER', now: new Date(date) },
        );
        return results.find((r) => r.attribute === 'vision');
      };
      await expect(bandOn('2027-11-30T00:00:00Z')).resolves.toMatchObject({
        band: 'GREEN',
        reCheckDue: true,
      });
      await expect(bandOn('2027-12-02T00:00:00Z')).resolves.toMatchObject({
        band: 'UNDER_RESEARCH',
        score: null,
      });
    });

    it('does not show an old physical sum under EVIDENCE_STEP', async () => {
      const { results } = await buildLensService('EVIDENCE_STEP', {
        data: { vision: 65 },
        meta: null,
      } as unknown as Physical).getPhysicalResults(STUDENT_ID, { viewerRole: 'URF_ADMIN', now });
      expect(results.find((r) => r.attribute === 'vision')).toMatchObject({
        score: 50,
        band: 'UNDER_RESEARCH',
      });
    });

    it.each(['TEACHER', 'FACILITATOR'])(
      'gives a %s number and band for the three banded attributes, but no number while under research',
      async (role) => {
        const byKey = await read(role);
        expect(Object.keys(byKey)).toEqual(['vision', 'hearing', 'movement']);
        expect(byKey.vision).toMatchObject({ score: 70, band: 'GREEN' });
        expect(byKey.movement).toMatchObject({ score: null, band: 'UNDER_RESEARCH' });
      },
    );

    it.each([
      ['PARENT', 'EVIDENCE_STEP'],
      ['STUDENT', 'EVIDENCE_STEP'],
      ['PARENT', 'LEGACY_SUM'],
      ['STUDENT', 'LEGACY_SUM'],
    ] as const)('gives a %s the band without any number under %s', async (role, model) => {
      const byKey = await read(role, model);
      expect(Object.keys(byKey)).toEqual(['vision', 'hearing', 'movement']);
      expect(byKey.vision.band).toBe(model === 'EVIDENCE_STEP' ? 'GREEN' : 'UNDER_RESEARCH');
      for (const entry of Object.values(byKey)) {
        expect(entry).not.toHaveProperty('score');
        expect(Object.values(entry).some((value) => typeof value === 'number')).toBe(false);
      }
    });
  });

  describe('GET /plan/:personId (Living Plan)', () => {
    const buildPlanService = (model: 'LEGACY_SUM' | 'EVIDENCE_STEP' = 'EVIDENCE_STEP') => {
      const person = { id: STUDENT_ID, name: 'Asha', deletedAt: null } as unknown as Person;
      const physical = {
        id: 'phys-1',
        personId: STUDENT_ID,
        data: { vision: 80, movement: 70, smell: 60 },
        meta: { vision: { clearCount12m: 6, lastEvidenceAt: '2026-12-01T00:00:00Z' } },
      } as unknown as Physical;

      return new PlanService(
        {
          findOne: jest.fn(async ({ where }: any) => (where.id === STUDENT_ID ? person : null)),
        } as any,
        { findOne: jest.fn(async () => physical) } as any,
        buildLensService(model, physical),
      );
    };

    it.each(['URF_ADMIN', 'TEACHER', 'PARENT'])(
      'shows a %s an area as available only once it has enough answers',
      async (viewerRole) => {
        const available = async (model: 'LEGACY_SUM' | 'EVIDENCE_STEP') => {
          const plan = await buildPlanService(model).getLivingPlan(STUDENT_ID, { viewerRole, now });
          return plan.physical.filter((p) => p.status === 'AVAILABLE').map((p) => p.attribute);
        };
        await expect(available('EVIDENCE_STEP')).resolves.toEqual(['vision']);
        // The old scoring counts no answers: any stored score is available
        await expect(available('LEGACY_SUM')).resolves.toEqual(['vision', 'movement', 'smell']);
      },
    );

    it('allows PARENT to read living plan of own child ONLY, denies other child, and returns ZERO numbers to PARENT', async () => {
      const { guard } = createAccessHarness();

      // Own child -> allowed
      await expect(
        guard.canActivate(
          makeCtx(PlanController, PlanController.prototype.getLivingPlan, {
            user: { id: PARENT_LINKED_ID, role: 'PARENT' },
            params: { personId: STUDENT_ID },
          }),
        ),
      ).resolves.toBe(true);

      // Unlinked child -> 403
      await expect(
        guard.canActivate(
          makeCtx(PlanController, PlanController.prototype.getLivingPlan, {
            user: { id: PARENT_UNLINKED_ID, role: 'PARENT' },
            params: { personId: STUDENT_ID },
          }),
        ),
      ).rejects.toThrow(ForbiddenException);

      // Linked TEACHER and FACILITATOR -> allowed; unlinked ones, STUDENT, EMPLOYER -> 403
      for (const role of ['TEACHER', 'FACILITATOR']) {
        await expect(
          guard.canActivate(
            makeCtx(PlanController, PlanController.prototype.getLivingPlan, {
              user: { id: TEACHER_LINKED_ID, role },
              params: { personId: STUDENT_ID },
            }),
          ),
        ).resolves.toBe(true);
      }

      for (const denied of [
        { id: TEACHER_UNLINKED_ID, role: 'TEACHER' },
        { id: TEACHER_UNLINKED_ID, role: 'FACILITATOR' },
        { id: STUDENT_ID, role: 'STUDENT' },
        { id: EMPLOYER_ID, role: 'EMPLOYER' },
      ]) {
        await expect(
          guard.canActivate(
            makeCtx(PlanController, PlanController.prototype.getLivingPlan, {
              user: denied,
              params: { personId: STUDENT_ID },
            }),
          ),
        ).rejects.toThrow(ForbiddenException);
      }

      const planService = buildPlanService();
      const parentPlan = await planService.getLivingPlan(STUDENT_ID, {
        viewerRole: 'PARENT',
        now,
      });

      expect(parentPlan.readOnly).toBe(true);
      expect(parentPlan.intelligences).toHaveLength(8);
      for (const item of parentPlan.intelligences) {
        expect(item.score).toBeUndefined();
        expect(item.clearCount12m).toBeUndefined();
      }
      for (const phys of parentPlan.physical) {
        expect(phys).not.toHaveProperty('value');
      }
      expect(parentPlan.physical.find((p) => p.attribute === 'vision')?.band).toBe('GREEN');

      const teacherPlan = await planService.getLivingPlan(STUDENT_ID, {
        viewerRole: 'TEACHER',
        now,
      });
      const teacherPhysical = Object.fromEntries(teacherPlan.physical.map((p) => [p.attribute, p]));
      expect(teacherPhysical.vision).toMatchObject({ band: 'GREEN', value: 80 });
      expect(teacherPhysical.movement).toMatchObject({ band: 'UNDER_RESEARCH', value: null });
      expect(teacherPhysical.smell).not.toHaveProperty('value');

      // Admin plan includes numeric scores
      const adminPlan = await planService.getLivingPlan(STUDENT_ID, {
        viewerRole: 'URF_ADMIN',
        now,
      });
      expect(adminPlan.intelligences.find((i) => i.key === 'kin')?.score).toBe(77.3);
      expect(adminPlan.physical.find((p) => p.attribute === 'vision')?.value).toBe(80);
      // An old sum: no answer counts under EVIDENCE_STEP yet
      expect(adminPlan.physical.find((p) => p.attribute === 'movement')?.value).toBe(50);
    });
  });

  describe('EMPLOYER read of rehearsal results (consent scope SHOWING_TO_EMPLOYERS)', () => {
    const buildTwinWorks = (consentAllowed: boolean) => {
      const bundle = validateTwinWorksSeedData(rawTwinWorks, rawPhysicalDraft);
      const roles: Role[] = bundle.roles.map((r) => ({ ...r }) as Role);
      const supports: Support[] = bundle.supports.map((s) => ({ ...s }) as Support);
      const intelData: Record<string, number> = {};
      for (const k of INTELLIGENCE_KEYS) {
        intelData[toLegacyIntelligenceKey(k)] = 75;
      }
      const consentService = {
        isStub: true,
        check: jest.fn(async (_id: string, scope: any) => ({
          allowed: consentAllowed,
          stub: true,
          scope,
          ...(consentAllowed ? {} : { reason: 'No employer consent' }),
        })),
      };
      const service = new TwinWorksService(
        {
          find: jest.fn(async () => roles),
          findOne: jest.fn(async ({ where }: any) => roles.find((r) => r.id === where.id) ?? null),
        } as any,
        { find: jest.fn(async () => supports) } as any,
        {
          findOne: jest.fn(async () => ({
            id: STUDENT_ID,
            username: 'P-02',
            metadata: { code: 'P-02', sample: true },
          })),
        } as any,
        {
          findOne: jest.fn(async () => ({ personId: STUDENT_ID, data: intelData, meta: null })),
        } as any,
        {
          findOne: jest.fn(async () => ({
            personId: STUDENT_ID,
            data: { vision: 10, movement: 80, hearing: 20 },
          })),
        } as any,
        new ProjectOStubGuardService(new IdentityService(), consentService),
        { get: jest.fn(async () => rawPhysicalDraft.groups) } as any,
        { getPhysicalResults: async () => ({ scoringModel: 'LEGACY_SUM', results: [] }) } as any,
      );
      return { service, consentService };
    };

    it('allows EMPLOYER rehearsal read when SHOWING_TO_EMPLOYERS consent is granted and blocks with 403 when denied', async () => {
      const allowedHarness = createAccessHarness({ employerConsentAllowed: true });
      await expect(
        allowedHarness.guard.canActivate(
          makeCtx(TwinWorksController, TwinWorksController.prototype.getRehearsalForPerson, {
            user: { id: EMPLOYER_ID, role: 'EMPLOYER' },
            params: { personId: STUDENT_ID },
          }),
        ),
      ).resolves.toBe(true);

      const deniedHarness = createAccessHarness({ employerConsentAllowed: false });
      await expect(
        deniedHarness.guard.canActivate(
          makeCtx(TwinWorksController, TwinWorksController.prototype.getRehearsalForPerson, {
            user: { id: EMPLOYER_ID, role: 'EMPLOYER' },
            params: { personId: STUDENT_ID },
          }),
        ),
      ).rejects.toThrow(ForbiddenException);

      // Service layer also enforces SHOWING_TO_EMPLOYERS consent scope
      const allowedSvc = buildTwinWorks(true);
      const res = await allowedSvc.service.rehearse(
        { personId: STUDENT_ID, roleId: 'R01', supports: [] },
        { viewerRole: 'EMPLOYER' },
      );
      expect(allowedSvc.consentService.check).toHaveBeenCalledWith(
        STUDENT_ID,
        'SHOWING_TO_EMPLOYERS',
      );
      expect(res.consentScope).toBe('SHOWING_TO_EMPLOYERS');
      expect(res.confirmedValuesOnly).toBe(true);

      // No physical number, gap or hint of one reaches an employer
      expect(res.physical).toEqual([]);
      expect(res.physicalSuggestions).toEqual([]);
      expect(res.requiredSupports).toHaveLength(1);
      expect(JSON.stringify([res.requiredSupports, res.workplaceActions])).not.toMatch(/\d/);
      const teacherRes = await allowedSvc.service.rehearse(
        { personId: STUDENT_ID, roleId: 'R01', supports: [] },
        { viewerRole: 'TEACHER' },
      );
      expect(teacherRes.physical.find((p) => p.attr === 'vision')?.value).toBe(10);

      const deniedSvc = buildTwinWorks(false);
      await expect(
        deniedSvc.service.rehearse(
          { personId: STUDENT_ID, roleId: 'R01', supports: [] },
          { viewerRole: 'EMPLOYER' },
        ),
      ).rejects.toThrow(ForbiddenException);
    });
  });
});
