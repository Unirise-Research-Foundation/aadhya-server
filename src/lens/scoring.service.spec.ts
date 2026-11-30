import {
  DOMAIN_ORDER,
  DomainCode,
  InstrumentDefinition,
  InstrumentItem,
} from './types/instrument';
import {
  IncompleteAssessmentError,
  LensScoringService,
  bandForAvgCode,
  pointsForCode,
} from './scoring.service';
import { LensProfileService } from './lens-profile.service';

function make64Items(): InstrumentItem[] {
  const items: InstrumentItem[] = [];
  let order = 1;
  for (const domainCode of DOMAIN_ORDER) {
    for (let i = 1; i <= 8; i++) {
      items.push({
        itemKey: `MI_${domainCode}_${i}`,
        displayOrder: order++,
        domainCode,
        text: { en: `${domainCode} item ${i}` },
      });
    }
  }
  return items;
}

const TEST_INSTRUMENT: InstrumentDefinition = {
  code: 'MI_SELF',
  version: '1.0',
  respondentType: 'SELF',
  name: { en: 'Multiple Intelligences Self' },
  languages: ['en', 'mr', 'kok'],
  itemsPerScreen: 5,
  format: 'TEXT',
  stages: ['Middle', 'Secondary'],
  maxPointsPerDomain: 40,
  scoringRule: 'ZERO_FLOOR_V1',
};

describe('LensScoringService (ZERO_FLOOR_V1)', () => {
  const scoringService = new LensScoringService();
  const profileService = new LensProfileService();
  const items = make64Items();

  it('maps responseCode 1..5 using ZERO_FLOOR_V1 (Completely disagree 5 -> 0)', () => {
    expect(pointsForCode(1)).toBe(5);
    expect(pointsForCode(2)).toBe(4);
    expect(pointsForCode(3)).toBe(3);
    expect(pointsForCode(4)).toBe(2);
    expect(pointsForCode(5)).toBe(0);
    expect(() => pointsForCode(0)).toThrow(RangeError);
    expect(() => pointsForCode(6)).toThrow(RangeError);
  });

  it('maps avgCode to EBA bands', () => {
    expect(bandForAvgCode(1.0)).toBe('GREEN');
    expect(bandForAvgCode(2.0)).toBe('GREEN');
    expect(bandForAvgCode(2.5)).toBe('YELLOW');
    expect(bandForAvgCode(3.5)).toBe('LIGHT_RED');
    expect(bandForAvgCode(4.5)).toBe('RED');
  });

  it('scores all-1 as 40/40 (100% GREEN) and flags straight-lining', () => {
    const answers = items.map((item) => ({
      itemKey: item.itemKey,
      responseCode: 1 as const,
    }));
    const res = scoringService.scoreAssessment({
      instrument: TEST_INSTRUMENT,
      items,
      answers,
    });
    expect(res.domains.every((d) => d.points === 40 && d.pct === 100 && d.band === 'GREEN')).toBe(
      true,
    );
    expect(res.qualityFlags.straightLining).toBe(true);
    expect(res.top3).toEqual(['L', 'LM', 'S', 'BK', 'M', 'IP', 'IA', 'N']);
  });

  it('scores all-5 as 0/40 (0% RED)', () => {
    const answers = items.map((item) => ({
      itemKey: item.itemKey,
      responseCode: 5 as const,
    }));
    const res = scoringService.scoreAssessment({
      instrument: TEST_INSTRUMENT,
      items,
      answers,
    });
    expect(res.domains.every((d) => d.points === 0 && d.pct === 0 && d.band === 'RED')).toBe(true);
    expect(res.qualityFlags.straightLining).toBe(true);
  });

  it('throws IncompleteAssessmentError (422) when items are missing', () => {
    const answers = items.slice(0, 63).map((item) => ({
      itemKey: item.itemKey,
      responseCode: 2 as const,
    }));
    expect(() =>
      scoringService.scoreAssessment({
        instrument: TEST_INSTRUMENT,
        items,
        answers,
      }),
    ).toThrow(IncompleteAssessmentError);
  });

  it('builds a LensProfile and exports TrajectoryLensResult', () => {
    const domainAnswers: Record<DomainCode, 1 | 2 | 3 | 4 | 5> = {
      L: 1,
      LM: 2,
      S: 1,
      BK: 4,
      M: 3,
      IP: 2,
      IA: 3,
      N: 5,
    };
    const answers = items.map((item) => ({
      itemKey: item.itemKey,
      responseCode: domainAnswers[item.domainCode],
    }));
    const scoring = scoringService.scoreAssessment({
      instrument: TEST_INSTRUMENT,
      items,
      answers,
    });
    const source = profileService.scoringResultToLensSource({
      role: 'SELF',
      observerCode: 'SELF',
      completed: '2026-11-30T12:00:00Z',
      format: 'TEXT',
      nepStage: 'Secondary',
      language: 'en',
      scoring,
    });
    const profile = profileService.buildLensProfile({
      studentId: 'GA-05-DEM-00107-1',
      profileDate: '2026-11-30',
      sources: [source],
    });
    expect(profile.combined?.pct.L).toBe(100);
    expect(profile.combined?.pct.N).toBe(0);
    const trajectory = profileService.toTrajectoryLensResult(source, 'GA-05-DEM-00107-1');
    expect(trajectory.code).toBe('GA-05-DEM-00107-1');
    expect(trajectory.scores.L).toBe(40);
    expect(trajectory.scores.N).toBe(0);
  });
});
