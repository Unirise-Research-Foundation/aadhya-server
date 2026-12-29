import { lensAnswers } from '../../test/lens-answers';
import { UnprocessableEntityException } from '@nestjs/common';
import { filterActiveActivitiesForVersion } from '../activities/active-activities.helper';
import { Activity } from '../entities/activity.entity';
import { Assessment } from '../entities/assessment.entity';
import { Intelligence } from '../entities/intelligence.entity';
import { Response } from '../entities/response.entity';
import { DEFAULT_SCORING_SETTINGS, type ScoringModel } from '../scoring';
import type { SettingsService } from '../settings/settings.service';
import { LENS_ASSESSMENT_CODE } from './lens.constants';
import { LensService } from './lens.service';

describe('LensService & active-version question filtering', () => {
  const buildService = (opts: {
    model: ScoringModel;
    requireAll64: boolean;
    activities: Activity[];
    responses: Response[];
    intelligence?: Intelligence | null;
    activeVersion?: number;
  }) => {
    const assessment = {
      id: 'assess-lens',
      code: LENS_ASSESSMENT_CODE,
      name: 'Lens Pehchan 64',
      activeVersion: opts.activeVersion ?? 1,
    } as Assessment;

    const assessmentRepo = {
      findOne: jest.fn(async () => assessment),
    };
    const activityRepo = {
      find: jest.fn(async () => opts.activities.filter((a) => a.isActive)),
    };
    const responseRepo = {
      find: jest.fn(async () => opts.responses),
    };
    const intelligenceRepo = {
      findOne: jest.fn(async () => opts.intelligence ?? null),
    };
    const settingsService = {
      get: jest.fn(async (key: string) => {
        if (key === 'lens.requireAll64') return opts.requireAll64;
        if (key === 'scoring.model') return opts.model;
        if (key === 'lens.viewDifferenceLimit') return 30;
        return undefined;
      }),
      getScoringSettings: jest.fn(async () => ({
        ...DEFAULT_SCORING_SETTINGS,
        model: opts.model,
      })),
    } as unknown as SettingsService;

    return new LensService(
      assessmentRepo as any,
      activityRepo as any,
      responseRepo as any,
      intelligenceRepo as any,
      settingsService,
      { findOne: jest.fn(async () => null) } as any,
    );
  };

  const makeActivities = (count: number): Activity[] =>
    Array.from({ length: count }, (_, i) => ({
      id: `act-${i + 1}`,
      assessmentId: 'assess-lens',
      itemKey: `ITEM_${i + 1}`,
      version: 1,
      isActive: true,
      metadata: { displayOrder: i + 1 },
    })) as unknown as Activity[];

  it('returns HTTP 422 in LEGACY_SUM mode when lens.requireAll64 is true and not all active statements are answered', async () => {
    const activities = makeActivities(64);
    const partialResponses = activities.slice(0, 63).map(
      (a, idx) =>
        ({
          id: `r-${idx}`,
          personId: 'p1',
          activityId: a.id,
          kind: 'ANSWER',
        }) as Response,
    );

    const service = buildService({
      model: 'LEGACY_SUM',
      requireAll64: true,
      activities,
      responses: partialResponses,
    });

    await expect(service.getReport('p1')).rejects.toThrow(UnprocessableEntityException);

    // The missing answer, stored for the new method, does not complete an old-method report
    const withNewMethodAnswer = buildService({
      model: 'LEGACY_SUM',
      requireAll64: true,
      activities,
      responses: [
        ...partialResponses,
        { id: 'r-new', activityId: activities[63].id, kind: 'ANSWER', source: 'LENS' } as Response,
      ],
    });
    await expect(withNewMethodAnswer.getReport('p1')).rejects.toThrow(UnprocessableEntityException);
  });

  it('returns 200 in LEGACY_SUM mode once all active statements are answered (or when requireAll64 is false)', async () => {
    const activities = makeActivities(4);
    const fullResponses = activities.map(
      (a, idx) =>
        ({
          id: `r-${idx}`,
          personId: 'p1',
          activityId: a.id,
          kind: 'ANSWER',
        }) as Response,
    );

    const completeSvc = buildService({
      model: 'LEGACY_SUM',
      requireAll64: true,
      activities,
      responses: fullResponses,
      intelligence: {
        personId: 'p1',
        data: { musical: 65 },
        meta: null,
      } as unknown as Intelligence,
    });

    const report = await completeSvc.getReport('p1', { viewerRole: 'TEACHER' });
    expect(report.isComplete).toBe(true);
    expect(report.answeredCount).toBe(4);
    expect(report.domains.find((d) => d.key === 'mus')?.score).toBe(65);

    const parentReport = await completeSvc.getReport('p1', { viewerRole: 'PARENT' });
    expect(parentReport.domains.every((d) => d.score === null)).toBe(true);
    expect(parentReport.answeredCount).toBeUndefined();

    const relaxedSvc = buildService({
      model: 'LEGACY_SUM',
      requireAll64: false,
      activities,
      responses: [],
    });
    const relaxedReport = await relaxedSvc.getReport('p1', { viewerRole: 'TEACHER' });
    expect(relaxedReport.isComplete).toBe(false);
    expect(relaxedReport.answeredCount).toBe(0);
  });

  it('allows partial answers in EVIDENCE_STEP mode and hides UNDER_RESEARCH scores from non-URF admins', async () => {
    const activities = makeActivities(64);
    const service = buildService({
      model: 'EVIDENCE_STEP',
      requireAll64: true,
      activities,
      responses: [
        ...lensAnswers('TEACHER', 't1', 'mus', [1, 1]),
        ...lensAnswers('TEACHER', 't1', 'spa', [1, 1, 1, 1, 1, 1, 2, 2]),
      ],
      // The stored running score mixes every respondent and must not be shown
      intelligence: { personId: 'p1', data: { SPATIAL: 12 }, meta: {} } as unknown as Intelligence,
    });

    const teacherReport = await service.getReport('p1', { viewerRole: 'TEACHER' });
    expect(teacherReport.scoringModel).toBe('EVIDENCE_STEP');
    expect(teacherReport.domains.find((d) => d.key === 'mus')?.band).toBe('UNDER_RESEARCH');
    expect(teacherReport.domains.find((d) => d.key === 'mus')?.score).toBeNull();
    expect(teacherReport.domains.find((d) => d.key === 'spa')?.score).toBe(77.3);

    const parentReport = await service.getReport('p1', { viewerRole: 'PARENT' });
    const parentSpatial = parentReport.domains.find((d) => d.key === 'spa');
    expect(parentSpatial).toMatchObject({ band: 'GREEN', score: null });
    expect(parentSpatial?.clearCount12m).toBeUndefined();
  });

  it('does not count old answers as answered under EVIDENCE_STEP', async () => {
    const activities = makeActivities(4);
    const old = activities.map(
      (a, i) => ({ id: `r-${i}`, activityId: a.id, kind: 'ANSWER', source: null }) as Response,
    );
    const read = (responses: Response[]) =>
      buildService({ model: 'EVIDENCE_STEP', requireAll64: true, activities, responses }).getReport(
        'p1',
        { viewerRole: 'TEACHER' },
      );

    await expect(read(old)).resolves.toMatchObject({ answeredCount: 0, isComplete: false });
    await expect(read([...old, { ...old[0], source: 'LENS' } as Response])).resolves.toMatchObject({
      answeredCount: 1,
      isComplete: false,
    });
  });

  it('shows only old scores under LEGACY_SUM, not what the new scoring left behind', async () => {
    const meta = {
      clearCount12m: 8,
      lastEvidenceAt: '2026-01-01T00:00:00Z',
      band: 'GREEN',
      reCheckDue: true,
    };
    const { results } = await buildService({
      model: 'LEGACY_SUM',
      requireAll64: false,
      activities: [],
      responses: [],
      intelligence: {
        personId: 'p1',
        data: { MUSICAL: 90, musical: 55, SPATIAL: 85, LINGUISTIC: 72 },
        meta: { MUSICAL: meta, SPATIAL: meta },
      } as unknown as Intelligence,
    }).getResults('p1', { viewerRole: 'TEACHER' });
    const byKey = Object.fromEntries(results.map((r) => [r.key, r]));

    expect(byKey.mus).toMatchObject({ score: 55, band: 'UNDER_RESEARCH', clearCount12m: 0 });
    expect(byKey.spa).toMatchObject({ score: 50, band: 'UNDER_RESEARCH' });
    // Changed by hand before such changes were written under the old name
    expect(byKey.lin.score).toBe(72);
  });

  it('filterActiveActivitiesForVersion returns only isActive rows up to activeVersion in displayOrder', () => {
    const rows = [
      { id: 'a1-v1', itemKey: 'K1', version: 1, isActive: false, metadata: { displayOrder: 1 } },
      { id: 'a1-v2', itemKey: 'K1', version: 2, isActive: true, metadata: { displayOrder: 1 } },
      { id: 'a2-v1', itemKey: 'K2', version: 1, isActive: true, metadata: { displayOrder: 2 } },
      { id: 'a3-v3', itemKey: 'K3', version: 3, isActive: true, metadata: { displayOrder: 3 } },
      {
        id: 'a4-removed',
        itemKey: 'K4',
        version: 1,
        isActive: false,
        metadata: { displayOrder: 4 },
      },
    ] as unknown as Activity[];

    const active = filterActiveActivitiesForVersion(rows, 2);
    expect(active.map((a) => a.id)).toEqual(['a1-v2', 'a2-v1']);
  });
});
