import { ForbiddenException, NotFoundException } from '@nestjs/common';
import { LensAssessment } from '../entities/lens-assessment.entity';
import { LensConsent } from '../entities/lens-consent.entity';
import { Person } from '../entities/person.entity';
import { LensAssessmentsService } from './lens-assessments.service';
import { LensInstrumentService } from './lens-instrument.service';
import { ConsentRequiredError, ProjectOService } from './project-o.service';
import { IncompleteAssessmentError, LensScoringService } from './scoring.service';
import type { ScoringResult } from './types/instrument';

describe('LensAssessmentsService Vertical Slice', () => {
  const seedService = new LensInstrumentService();
  const scoringService = new LensScoringService();
  const projectOService = new ProjectOService();

  const teacher = { id: '110e8400-e29b-41d4-a716-446655440001', role: 'TEACHER' };

  const createService = () => {
    const store = new Map<string, LensAssessment>();
    const mockAssessmentRepo = {
      create: jest.fn((data: Partial<LensAssessment>) => ({
        id: '660e8400-e29b-41d4-a716-446655440001',
        createdAt: new Date(),
        updatedAt: new Date(),
        ...data,
      })),
      save: jest.fn(async (entity: LensAssessment) => {
        store.set(entity.id, { ...entity });
        return store.get(entity.id)!;
      }),
      findOne: jest.fn(async ({ where }: { where: { id: string } }) => store.get(where.id) ?? null),
    };
    const mockConsentRepo = {
      findOne: jest.fn(),
    };
    const mockPersonRepo = {
      findOne: jest.fn(),
    };

    const mockAccessService = { checkAccess: jest.fn().mockResolvedValue({ allowed: true }) };

    const service = new LensAssessmentsService(
      mockAssessmentRepo as any,
      mockConsentRepo as any,
      mockPersonRepo as any,
      seedService,
      scoringService,
      projectOService,
      mockAccessService as any,
    );

    return { service, mockAssessmentRepo, mockConsentRepo, mockPersonRepo, mockAccessService };
  };

  it('loads 64 EBA_OBS items from read-only seed and falls back UI es/hi to en', () => {
    const localized = seedService.getLocalizedInstrument('EBA_OBS', 'es');
    expect(localized.language).toBe('en');
    expect(localized.requestedLocale).toBe('es');
    expect(localized.items).toHaveLength(64);
    expect(() => seedService.getInstrumentSeed('UNKNOWN')).toThrow(NotFoundException);
  });

  it('enforces Project O consent on start, saves answers, throws 422 when incomplete, and scores ZERO_FLOOR_V1 on complete', async () => {
    const { service, mockConsentRepo, mockPersonRepo } = createService();
    const personId = '550e8400-e29b-41d4-a716-446655440000';
    mockPersonRepo.findOne.mockResolvedValue({ id: personId } as Person);

    // Missing consent throws 403 ConsentRequiredError
    mockConsentRepo.findOne.mockResolvedValueOnce(null);
    await expect(
      service.startAssessment(
        {
          instrumentCode: 'EBA_OBS',
          subjectPersonId: personId,
          subjectStudentId: 'GA-05-DEM-00107-1',
          respondentRole: 'TEACHER',
          observerCode: 'T-A',
        },
        teacher,
      ),
    ).rejects.toThrow(ConsentRequiredError);

    // Sample DEM consent allows start
    mockConsentRepo.findOne.mockResolvedValueOnce({
      studentId: 'GA-05-DEM-00107-1',
      school: 'DEM',
      sample: true,
      scopes: [],
      withdrawnAt: null,
    } as Partial<LensConsent>);

    const started = await service.startAssessment(
      {
        instrumentCode: 'EBA_OBS',
        subjectPersonId: personId,
        subjectStudentId: 'GA-05-DEM-00107-1',
        respondentRole: 'TEACHER',
        observerCode: 'T-A',
        language: 'en',
        nepStage: 'Secondary',
      },
      teacher,
    );
    expect(started.status).toBe('in_progress');

    // Completing with 63/64 throws 422 IncompleteAssessmentError
    const seed = seedService.getInstrumentSeed('EBA_OBS');
    for (const item of seed.items.slice(0, 63)) {
      await service.submitAnswer(
        {
          assessmentId: started.id,
          itemKey: item.itemKey,
          responseCode: item.domainCode === 'N' ? 1 : 3,
        },
        teacher,
      );
    }
    await expect(service.completeAssessment({ assessmentId: started.id }, teacher)).rejects.toThrow(
      IncompleteAssessmentError,
    );

    // Submit final item and complete
    const lastItem = seed.items[63];
    await service.submitAnswer(
      {
        assessmentId: started.id,
        itemKey: lastItem.itemKey,
        responseCode: lastItem.domainCode === 'N' ? 1 : 3,
      },
      teacher,
    );

    const completed = await service.completeAssessment({ assessmentId: started.id }, teacher);
    expect(completed.status).toBe('completed');
    const nDomain = (completed.scoring as ScoringResult).domains.find((d) => d.code === 'N')!;
    expect(nDomain.points).toBe(40);
    expect(nDomain.band).toBe('GREEN');
    expect((completed.scoring as ScoringResult).top3[0]).toBe('N');
  });

  it('keeps records to whoever started them, derives the respondent role and hides numbers from parents', async () => {
    const { service, mockPersonRepo, mockAccessService } = createService();
    const parent = { id: '220e8400-e29b-41d4-a716-446655440002', role: 'PARENT' };
    const personId = '550e8400-e29b-41d4-a716-446655440000';
    mockPersonRepo.findOne.mockResolvedValue({ id: personId } as Person);

    const started = await service.startAssessment(
      {
        instrumentCode: 'EBA_OBS',
        subjectPersonId: personId,
        respondentRole: 'TEACHER',
        observerCode: 'P-1',
      },
      parent,
    );
    expect(started.respondentRole).toBe('PARENT');

    const answer = { assessmentId: started.id, itemKey: 'x', responseCode: 1 };
    await expect(service.submitAnswer(answer, teacher)).rejects.toThrow(ForbiddenException);
    await expect(service.getAssessment(started.id, teacher)).rejects.toThrow(ForbiddenException);
    await expect(
      service.getAssessment(started.id, { id: 'admin', role: 'URF_ADMIN' }),
    ).resolves.toMatchObject({ id: started.id });

    for (const item of seedService.getInstrumentSeed('EBA_OBS').items) {
      await service.submitAnswer(
        { assessmentId: started.id, itemKey: item.itemKey, responseCode: 1 },
        parent,
      );
    }
    const completed = await service.completeAssessment({ assessmentId: started.id }, parent);
    expect(completed.scoring.domains[0]).toEqual({ code: expect.any(String), band: 'GREEN' });
    expect(completed.scoring).not.toHaveProperty('top3');
    const read = await service.getAssessment(started.id, parent);
    expect(JSON.stringify(read.result)).not.toMatch(/points|pct|avgCode|rank/);

    // A removed link closes the record again
    mockAccessService.checkAccess.mockResolvedValue({ allowed: false });
    await expect(service.getAssessment(started.id, parent)).rejects.toThrow(ForbiddenException);
  });
});
