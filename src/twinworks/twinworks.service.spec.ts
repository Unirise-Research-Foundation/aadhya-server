import 'reflect-metadata';
import { readFileSync } from 'fs';
import { join } from 'path';
import {
  BadRequestException,
  ForbiddenException,
  Logger,
  NotFoundException,
  UnprocessableEntityException,
  ValidationPipe,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { REQUIRE_PERMISSION_KEY } from '../access/require-permission.decorator';
import {
  INTELLIGENCE_KEYS,
  toActivityAttributeKey,
  toLegacyIntelligenceKey,
} from '../constants/intelligence.constants';
import type { Intelligence } from '../entities/intelligence.entity';
import type { Person } from '../entities/person.entity';
import type { Physical } from '../entities/physical.entity';
import type { Role } from '../entities/role.entity';
import type { Support } from '../entities/support.entity';
import { ConsentService } from '../project-o/consent.service';
import { IdentityService } from '../project-o/identity.service';
import { ProjectOStubGuardService } from '../project-o/project-o-guard.service';
import { RehearseDto } from './dto/rehearse.dto';
import { DEFAULT_SETTINGS_VALUES } from '../settings/settings.schema';
import { TwinWorksController } from './twinworks.controller';
import { validateTwinWorksSeedData } from './twinworks-seed.service';
import { TwinWorksService } from './twinworks.service';

const rawTwinWorks = JSON.parse(
  readFileSync(join(process.cwd(), 'src/data/seed/TwinWorks_Seed.json'), 'utf8'),
);
const rawPhysicalDraft = JSON.parse(
  readFileSync(join(process.cwd(), 'src/data/seed/physical_minimums_draft.json'), 'utf8'),
);

const P02_UUID = '22222222-2222-4222-8222-222222222202';
const P06_UUID = '66666666-6666-4666-8666-666666666606';
const REAL_UUID = '99999999-9999-4999-8999-999999999999';

function toLegacyData(profile: Record<string, number>): Record<string, number> {
  const data: Record<string, number> = {};
  for (const k of INTELLIGENCE_KEYS) {
    data[toLegacyIntelligenceKey(k)] = profile[k];
  }
  return data;
}

function createServiceHarness() {
  const bundle = validateTwinWorksSeedData(rawTwinWorks, rawPhysicalDraft);
  const p02Seed = rawTwinWorks.students.find((s: any) => s.code === 'P-02');
  const p06Seed = rawTwinWorks.students.find((s: any) => s.code === 'P-06');

  const roles: Role[] = bundle.roles.map((r) => ({ ...r }) as Role);
  const supports: Support[] = bundle.supports.map((s) => ({ ...s }) as Support);
  const people: Person[] = [
    {
      id: P02_UUID,
      username: 'P-02',
      metadata: { code: 'P-02', studentId: p02Seed.studentId, sample: true },
    } as unknown as Person,
    {
      id: P06_UUID,
      username: 'P-06',
      metadata: { code: 'P-06', studentId: p06Seed.studentId, sample: true },
    } as unknown as Person,
    {
      id: REAL_UUID,
      username: 'real-student',
      metadata: null,
    } as unknown as Person,
  ];
  const intelligences: Intelligence[] = [
    {
      id: 'intel-p02',
      personId: P02_UUID,
      data: toLegacyData(p02Seed.profile),
      meta: null,
    } as Intelligence,
    {
      id: 'intel-p06',
      personId: P06_UUID,
      data: toLegacyData(p06Seed.profile),
      meta: null,
    } as Intelligence,
    {
      id: 'intel-real',
      personId: REAL_UUID,
      data: toLegacyData(p02Seed.profile),
      meta: null,
    } as Intelligence,
  ];
  const physicals: Physical[] = [
    {
      id: 'phys-p02',
      personId: P02_UUID,
      data: { vision: 25, movement: 70 },
      meta: null,
    } as Physical,
    {
      id: 'phys-p06',
      personId: P06_UUID,
      data: { vision: 80, movement: 30 },
      meta: null,
    } as Physical,
    {
      id: 'phys-real',
      personId: REAL_UUID,
      data: { vision: 80, movement: 80 },
      meta: null,
    } as Physical,
  ];

  const roleRepo = {
    find: jest.fn(async ({ where }: any = {}) =>
      where?.stream ? roles.filter((r) => r.stream === where.stream) : roles,
    ),
    findOne: jest.fn(async ({ where }: any) => roles.find((r) => r.id === where.id) ?? null),
  };
  const supportRepo = {
    find: jest.fn(async () => supports),
  };
  const personRepo = {
    findOne: jest.fn(async ({ where }: any) => people.find((p) => p.id === where.id) ?? null),
  };
  const intelligenceRepo = {
    findOne: jest.fn(
      async ({ where }: any) => intelligences.find((i) => i.personId === where.personId) ?? null,
    ),
  };
  const physicalRepo = {
    findOne: jest.fn(
      async ({ where }: any) => physicals.find((p) => p.personId === where.personId) ?? null,
    ),
  };

  const guard = new ProjectOStubGuardService(new IdentityService(), new ConsentService());
  const physicalMinimums = structuredClone(DEFAULT_SETTINGS_VALUES['twinworks.physicalMinimums']);
  const lensService = {
    getPhysicalResults: jest.fn(
      async (): Promise<any> => ({ scoringModel: 'LEGACY_SUM', results: [] }),
    ),
    getResults: jest.fn(async () => ({
      results: INTELLIGENCE_KEYS.map((key) => ({ key, band: 'GREEN' })),
    })),
  };
  const service = new TwinWorksService(
    roleRepo as any,
    supportRepo as any,
    personRepo as any,
    intelligenceRepo as any,
    physicalRepo as any,
    guard,
    { get: jest.fn(async () => physicalMinimums) } as any,
    lensService as any,
  );

  return {
    service,
    lensService,
    physicalMinimums,
    roles,
    supports,
    people,
    intelligences,
    physicals,
  };
}

describe('TwinWorksService, DTO, and Controller (D1, D2, D3)', () => {
  beforeEach(() => {
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    delete process.env.ALLOW_STUBS_FOR_REAL_DATA;
  });

  afterEach(() => {
    jest.restoreAllMocks();
    delete process.env.ALLOW_STUBS_FOR_REAL_DATA;
  });

  describe('RehearseDto validation', () => {
    const pipe = new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: true,
      transform: true,
    });

    const validate = (payload: Record<string, unknown>) =>
      pipe.transform(payload, { type: 'body', metatype: RehearseDto });

    it('accepts valid rehearse payload and rejects invalid fields', async () => {
      const ok = await validate({
        personId: P02_UUID,
        roleId: 'R01',
        supports: ['tactile', 'audio'],
      });
      expect(ok).toBeInstanceOf(RehearseDto);

      await expect(
        validate({ personId: 'not-a-uuid', roleId: 'R01', supports: [] }),
      ).rejects.toThrow(BadRequestException);

      await expect(validate({ personId: P02_UUID, roleId: '', supports: [] })).rejects.toThrow(
        BadRequestException,
      );

      await expect(
        validate({ personId: P02_UUID, roleId: 'R01', supports: 'tactile' }),
      ).rejects.toThrow(BadRequestException);

      await expect(
        validate({ personId: P02_UUID, roleId: 'R01', supports: [], extra: 1 }),
      ).rejects.toThrow(BadRequestException);
    });
  });

  describe('TwinWorksService.rehearse', () => {
    it('returns exact golden response for P-02 as R01 with tactile+audio', async () => {
      const { service } = createServiceHarness();
      const res = await service.rehearse({
        personId: P02_UUID,
        roleId: 'R01',
        supports: ['tactile', 'audio'],
      });

      expect(res.match).toBe(88);
      expect(res.matchNoSupports).toBe(76);
      expect(res.physicalReading).toBe('OK');
      expect(res.draft).toBe(true);
      expect(res.idStub).toBe(true);
      expect(res.consentStub).toBe(true);
      expect(res.intelligenceLines).toHaveLength(8);
      expect(res.physical.find((p) => p.attr === 'vision')).toMatchObject({
        attr: 'vision',
        min: 60,
        value: 25,
        gap: 35,
        closed: 35,
        left: 0,
      });
    });

    it('returns WORKPLACE_CHANGE_NEEDED and sheet readingText for P-06 as I01 with seating+buddy', async () => {
      const { service } = createServiceHarness();
      const res = await service.rehearse({
        personId: P06_UUID,
        roleId: 'I01',
        supports: ['seating', 'buddy'],
      });

      expect(res.physicalReading).toBe('WORKPLACE_CHANGE_NEEDED');
      expect(res.readingText).toBe('workplace change needed');
      expect(res.draft).toBe(true);
      expect(res.physical.find((p) => p.attr === 'movement')).toMatchObject({
        attr: 'movement',
        min: 75,
        value: 30,
        gap: 45,
        closed: 35,
        left: 10,
      });
    });

    it('gives an employer the overall match but nothing per intelligence', async () => {
      const { service } = createServiceHarness();
      const request = { personId: P02_UUID, roleId: 'R01', supports: ['tactile', 'audio'] };
      const res = await service.rehearse(request, { viewerRole: 'EMPLOYER' });

      expect(res).toMatchObject({ match: 88, matchNoSupports: 76, intelligenceLines: [] });
      expect(JSON.stringify(res)).not.toMatch(/"(student|gap|closed|left|demand|value)":/);

      const teacher = await service.rehearse(request, { viewerRole: 'TEACHER' });
      expect(teacher.intelligenceLines).toHaveLength(8);
    });

    it.each([
      ['R10', 'LC-OSH-43-NIGHT'],
      ['R17', 'LC-OSH-44-DANGEROUS'],
    ])('lists the legal condition of %s as workplace actions', async (roleId, condition) => {
      const { law, workplaceActions } = rawTwinWorks.legalConditions[condition];
      const { service } = createServiceHarness();
      for (const viewerRole of ['TEACHER', 'EMPLOYER']) {
        const request = { personId: P02_UUID, roleId, supports: [] };
        const res = await service.rehearse(request, { viewerRole });
        expect(res.legalConditions).toEqual([{ condition, law, actions: workplaceActions }]);
      }
    });

    it('lists no legal condition for a role without one, and never hides an unknown one', async () => {
      const { service, roles } = createServiceHarness();
      const request = { personId: P02_UUID, roleId: 'R01', supports: [] };
      expect((await service.rehearse(request)).legalConditions).toEqual([]);

      roles.find((role) => role.id === 'R01')!.legalConditions = ['LC-NEW'];
      expect((await service.rehearse(request)).legalConditions).toEqual([
        { condition: 'LC-NEW', law: null, actions: [] },
      ]);
    });

    it.each([
      ['LEGACY_SUM', 30],
      ['EVIDENCE_STEP', 90],
    ])('uses only the scores of %s when both are stored', async (scoringModel, expected) => {
      const { service, lensService, intelligences } = createServiceHarness();
      const record = intelligences.find((i) => i.personId === P02_UUID)!;
      const entry = { clearCount12m: 8, lastEvidenceAt: null, band: 'GREEN', reCheckDue: false };
      const names = INTELLIGENCE_KEYS.map(toLegacyIntelligenceKey);
      record.data = Object.fromEntries([
        ...INTELLIGENCE_KEYS.map((k) => [toActivityAttributeKey(k), 30]),
        ...names.map((name) => [name, 90]),
      ]);
      record.meta = Object.fromEntries(names.map((name) => [name, entry])) as Intelligence['meta'];
      lensService.getPhysicalResults.mockResolvedValueOnce({ scoringModel, results: [] });

      const res = await service.rehearse({ personId: P02_UUID, roleId: 'R01', supports: [] });
      expect(res.intelligenceLines.map((line) => line.student)).toEqual(Array(8).fill(expected));
    });

    it('refuses under the old scoring when a student only has scores of the new one', async () => {
      const { service, intelligences } = createServiceHarness();
      const record = intelligences.find((i) => i.personId === P02_UUID)!;
      record.meta = Object.fromEntries(
        Object.keys(record.data).map((name) => [name, { band: 'GREEN' }]),
      ) as unknown as Intelligence['meta'];
      await expect(
        service.rehearse({ personId: P02_UUID, roleId: 'R01', supports: [] }),
      ).rejects.toThrow('Intelligence profile not found');
    });

    it('counts a physical score with too few answers for a band as not known yet', async () => {
      const { service, lensService } = createServiceHarness();
      const request = { personId: P06_UUID, roleId: 'I01', supports: [] };
      const movement = async (band: string) => {
        lensService.getPhysicalResults.mockResolvedValueOnce({
          scoringModel: 'EVIDENCE_STEP',
          results: [
            { attribute: 'vision', band: 'GREEN', score: 80 },
            { attribute: 'hearing', band: 'GREEN', score: 80 },
            { attribute: 'movement', band, score: 30 },
          ],
        });
        const result = await service.rehearse(request);
        return result.physical.find((line) => line.attr === 'movement');
      };
      await expect(movement('RED')).resolves.toMatchObject({ value: 30, gap: 45 });
      await expect(movement('UNDER_RESEARCH')).resolves.toMatchObject({
        value: null,
        status: 'UNDER_RESEARCH',
      });
    });

    it('refuses when an intelligence has too few answers, without saying which', async () => {
      const { service, lensService, intelligences } = createServiceHarness();
      const refusal = async (missing: string, viewerRole: string) => {
        lensService.getPhysicalResults.mockResolvedValueOnce({
          scoringModel: 'EVIDENCE_STEP',
          results: [],
        });
        lensService.getResults.mockResolvedValueOnce({
          results: INTELLIGENCE_KEYS.map((key) => ({
            key,
            band: key === missing ? 'UNDER_RESEARCH' : 'GREEN',
          })),
        });
        const error = await service
          .rehearse({ personId: P02_UUID, roleId: 'R01', supports: [] }, { viewerRole })
          .catch((e) => e);
        expect(error).toBeInstanceOf(UnprocessableEntityException);
        return error.getResponse();
      };

      const answer = await refusal('spa', 'EMPLOYER');
      expect(answer.message).toBe(
        'This student does not have enough answers yet for a job rehearsal',
      );
      for (const key of INTELLIGENCE_KEYS) {
        await expect(refusal(key, 'EMPLOYER')).resolves.toEqual(answer);
      }
      await expect(refusal('mus', 'TEACHER')).resolves.toEqual(answer);

      // Nor does it differ when a score, or all of them, were never stored
      delete intelligences[0].data.SPATIAL;
      await expect(refusal('spa', 'EMPLOYER')).resolves.toEqual(answer);
      intelligences.splice(0, 1);
      await expect(refusal('spa', 'EMPLOYER')).resolves.toEqual(answer);
    });

    it('uses the minimums in the setting, not the copy on the role row', async () => {
      const { service, physicalMinimums } = createServiceHarness();
      const request = { personId: P06_UUID, roleId: 'I01', supports: [] };
      expect((await service.rehearse(request)).physicalReading).toBe('WORKPLACE_CHANGE_NEEDED');

      physicalMinimums.outdoor.minimums = { movement: 20 };
      expect((await service.rehearse(request)).physicalReading).toBe('OK');
      const listed = (await service.listRoles()).find((role) => role.id === 'I01');
      expect(listed?.physicalMinimums).toEqual({ movement: 20 });
    });

    it('blocks non-sample real students with 403 while stubs are active and allows when ALLOW_STUBS_FOR_REAL_DATA=true', async () => {
      const { service } = createServiceHarness();

      await expect(
        service.rehearse({
          personId: REAL_UUID,
          roleId: 'R01',
          supports: [],
        }),
      ).rejects.toThrow(ForbiddenException);

      process.env.ALLOW_STUBS_FOR_REAL_DATA = 'true';
      const allowed = await service.rehearse({
        personId: REAL_UUID,
        roleId: 'R01',
        supports: [],
      });
      expect(allowed.match).toBe(76);
      expect(allowed.idStub).toBe(true);
      expect(allowed.consentStub).toBe(true);
    });

    it('returns meaningful HTTP errors for missing person/role/intelligence and unknown support, and UNDER_RESEARCH when physical row is absent', async () => {
      const { service, intelligences, physicals } = createServiceHarness();

      await expect(
        service.rehearse({
          personId: '00000000-0000-4000-8000-000000000000',
          roleId: 'R01',
          supports: [],
        }),
      ).rejects.toThrow(NotFoundException);

      await expect(
        service.rehearse({
          personId: P02_UUID,
          roleId: 'R999',
          supports: [],
        }),
      ).rejects.toThrow(NotFoundException);

      await expect(
        service.rehearse({
          personId: P02_UUID,
          roleId: 'R01',
          supports: ['unknown_support'],
        }),
      ).rejects.toThrow(BadRequestException);

      // Missing physical record -> UNDER_RESEARCH (never excludes role)
      physicals.splice(
        physicals.findIndex((p) => p.personId === P02_UUID),
        1,
      );
      const noPhys = await service.rehearse({
        personId: P02_UUID,
        roleId: 'R01',
        supports: ['tactile', 'audio'],
      });
      expect(noPhys.match).toBe(88);
      expect(noPhys.physicalReading).toBe('UNDER_RESEARCH');

      // Missing intelligence record -> 422 UnprocessableEntityException
      intelligences.splice(
        intelligences.findIndex((i) => i.personId === P02_UUID),
        1,
      );
      await expect(
        service.rehearse({
          personId: P02_UUID,
          roleId: 'R01',
          supports: [],
        }),
      ).rejects.toThrow(UnprocessableEntityException);
    });
  });

  describe('TwinWorksController RBAC metadata', () => {
    it('requires rehearsal.read permission on POST /twinworks/rehearse and GET /twinworks/:personId/rehearsal', () => {
      const reflector = new Reflector();
      const postMeta = reflector.getAllAndOverride(REQUIRE_PERMISSION_KEY, [
        TwinWorksController.prototype.rehearse,
        TwinWorksController,
      ]);
      const getMeta = reflector.getAllAndOverride(REQUIRE_PERMISSION_KEY, [
        TwinWorksController.prototype.getRehearsalForPerson,
        TwinWorksController,
      ]);

      expect(postMeta).toMatchObject({ action: 'rehearsal.read', personIdSource: 'body' });
      expect(getMeta).toMatchObject({ action: 'rehearsal.read', personIdSource: 'params' });
    });
  });
});
