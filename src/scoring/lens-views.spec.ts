import { lensAnswers } from '../../test/lens-answers';
import type { Response } from '../entities/response.entity';
import { DEFAULT_SCORING_SETTINGS } from './constants';
import { buildLensViews } from './lens-views';
import type { ScoringSettings } from './types';

const settings: ScoringSettings = { ...DEFAULT_SCORING_SETTINGS, model: 'EVIDENCE_STEP' };
const now = new Date('2026-12-17T00:00:00Z');
const TEACHER_CODES = [1, 1, 1, 1, 1, 1, 2, 2];
const PARENT_CODES = Array(8).fill(4);
const musical = (responses: Response[], limit = 30) =>
  buildLensViews(responses, settings, limit, now).mus;

describe('buildLensViews', () => {
  const both = [
    ...lensAnswers('TEACHER', 't1', 'mus', TEACHER_CODES),
    ...lensAnswers('PARENT', 'p1', 'mus', PARENT_CODES),
  ];

  it('scores teacher and parent separately, averages them and flags a difference of 30 or more', () => {
    const result = musical(both);
    expect(result.views.map((v) => [v.respondentRole, v.score, v.band])).toEqual([
      ['TEACHER', 77.3, 'GREEN'],
      ['PARENT', 26.8, 'RED'],
    ]);
    expect(result.average).toBeCloseTo(52.05, 0);
    expect(result.band).toBe('YELLOW');
    expect(result.viewsDiffer).toBe(true);
  });

  it('turns the flag on at exactly the limit (77.3 - 26.8 = 50.5)', () => {
    expect(musical(both, 50.5).viewsDiffer).toBe(true);
    expect(musical(both, 50.6).viewsDiffer).toBe(false);
  });

  it('adds the student view and scores it like any other', () => {
    const result = musical([...both, ...lensAnswers('STUDENT', 's1', 'mus', TEACHER_CODES)]);
    expect(result.views.map((v) => v.respondentRole)).toEqual(['TEACHER', 'PARENT', 'STUDENT']);
    expect(result.average).toBe(60.5);
  });

  it('leaves a view with too few clear answers out of the average and the flag', () => {
    const result = musical([
      ...lensAnswers('TEACHER', 't1', 'mus', TEACHER_CODES),
      ...lensAnswers('PARENT', 'p1', 'mus', [3, 3]),
    ]);
    expect(result.views[1].band).toBe('UNDER_RESEARCH');
    expect(result.average).toBe(77.3);
    expect(result.viewsDiffer).toBe(false);
  });

  it('has no average when no view is ready', () => {
    const result = musical(lensAnswers('TEACHER', 't1', 'mus', [1, 1]));
    expect(result.average).toBeNull();
    expect(result.band).toBe('UNDER_RESEARCH');
  });

  it('uses only the teacher who answered last', () => {
    const result = musical([
      ...lensAnswers('TEACHER', 't2', 'mus', PARENT_CODES, '2026-12-05T00:00:00.000Z'),
      ...lensAnswers('TEACHER', 't1', 'mus', TEACHER_CODES),
    ]);
    expect(result.views.map((v) => v.score)).toEqual([26.8]);
  });

  it('ignores session notes and keeps other intelligences separate', () => {
    const [note] = lensAnswers('TEACHER', 't1', 'mus', [0]);
    const result = buildLensViews(
      [...both, { ...note, source: 'SESSION', target: 0, strength: 1 } as Response],
      settings,
      30,
      now,
    );
    expect(result.mus.views[0].score).toBe(77.3);
    expect(result.spa.views).toEqual([]);
  });

  it('counts answers given after an override in the same visit', () => {
    const [before, after] = [
      ...lensAnswers('TEACHER', 't1', 'mus', [1], '2026-12-01T10:00:00.000Z'),
      ...lensAnswers('TEACHER', 't1', 'mus', [1], '2026-12-01T11:00:00.000Z'),
    ].map((r) => ({ ...r, visitId: 'v1', visit: { visitDate: new Date('2026-12-01T10:00:00Z') } }));
    const override = {
      id: 'o1',
      kind: 'OVERRIDE',
      source: 'OVERRIDE',
      attribute: 'mus',
      setValue: 30,
      metadata: { answeredAt: '2026-12-01T10:30:00.000Z' },
      createdAt: new Date('2026-12-01T10:30:00Z'),
    };
    const { mus } = buildLensViews(
      [before, after, override] as unknown as Parameters<typeof buildLensViews>[0],
      DEFAULT_SCORING_SETTINGS,
      30,
      new Date('2026-12-02T00:00:00Z'),
    );
    expect(mus.views[0]).toMatchObject({ score: 37, clearCount12m: 2 });
  });

  const byHand = (setValue: number) =>
    ({
      id: 'o1',
      domain: 'intelligence',
      attribute: 'mus',
      kind: 'OVERRIDE',
      source: 'OVERRIDE',
      setValue,
      metadata: { answeredAt: '2026-12-10T00:00:00.000Z' },
      createdAt: new Date('2026-12-10T00:00:00.000Z'),
    }) as unknown as Response;

  it.each([
    ['no answers', []],
    ['two answers', lensAnswers('TEACHER', 't1', 'mus', [1, 1])],
  ])('gives the score set by hand with %s, still without a band', (_label, answers) => {
    const result = musical([...answers, byHand(65)]);
    expect(result.average).toBe(65);
    expect(result.band).toBe('UNDER_RESEARCH');
  });

  it('does not let rounding lift 69.95 into green', () => {
    const result = musical([...both, byHand(69.95)]);
    expect(result.views.map((v) => [v.score, v.band])).toEqual([
      [70, 'YELLOW'],
      [70, 'YELLOW'],
    ]);
    expect(result.band).toBe('YELLOW');
    expect(musical([...both, byHand(70)]).band).toBe('GREEN');
  });

  it('lets an applied override reset every view', () => {
    const result = musical([...both, byHand(65)]);
    expect(result.views.map((v) => v.score)).toEqual([65, 65]);
    expect(result.average).toBe(65);
    expect(result.viewsDiffer).toBe(false);
  });
});
