import { ForbiddenException } from '@nestjs/common';
import { ResponsesController } from './responses.controller';
import { ResponsesService } from './responses.service';

describe('Answers about someone else', () => {
  const rows = [
    {
      id: 'new',
      kind: 'ANSWER',
      observerId: 't1',
      strength: 1,
      metadata: {},
      responseData: { optionValue: 1 },
    },
    {
      id: 'old',
      kind: 'ANSWER',
      newScore: 55,
      metadata: { answeredBy: 't1', scoreDelta: 5 },
      responseData: { optionValue: 2 },
    },
    { id: 'student', kind: 'ANSWER', observerId: 's1', metadata: { answeredBy: 's1' } },
  ];
  const serviceFor = (model: string) =>
    new ResponsesService(
      { find: jest.fn(async () => rows) } as any,
      {} as any,
      { get: jest.fn(async () => model), hidesRawScoresFrom: jest.fn(async () => false) } as any,
      {} as any,
      {} as any,
    );

  it.each([
    ['EVIDENCE_STEP', { id: 'new', kind: 'ANSWER', observerId: 't1', optionValue: 1 }],
    ['LEGACY_SUM', { id: 'old', kind: 'ANSWER', optionValue: 2 }],
  ])('lists only your own answers and no scores under %s', async (model, expected) => {
    const { optionValue, ...rest } = expected;
    await expect(
      new ResponsesController(serviceFor(model)).getMyResponses({ id: 't1' }, 's1'),
    ).resolves.toEqual([{ ...rest, responseData: { optionValue } }]);
  });

  it('lists your own Lens answers on request while the old scoring is on', async () => {
    const mine = (id: string, personId?: string) =>
      new ResponsesController(serviceFor('LEGACY_SUM')).getMyResponses(
        { id },
        personId,
        'EVIDENCE_STEP',
      );
    await expect(mine('t1', 's1')).resolves.toEqual([
      { id: 'new', kind: 'ANSWER', observerId: 't1', responseData: { optionValue: 1 } },
    ]);
    await expect(mine('s1')).resolves.toEqual([
      { id: 'student', kind: 'ANSWER', observerId: 's1' },
    ]);
  });

  it('gives no scores back to the person who answered about someone else', async () => {
    const result = { scores: { musical: 55 }, domain: 'intelligence' };
    const submit = (user: { id: string; role: string }, personId?: string) =>
      new ResponsesController({ submitAnswer: jest.fn(async () => result) } as any).submitAnswer(
        { activityId: 'a1', optionValue: 1, personId } as any,
        user,
      );
    await expect(submit({ id: 'p1', role: 'PARENT' }, 's1')).resolves.not.toHaveProperty('scores');
    await expect(submit({ id: 't1', role: 'TEACHER' }, 's1')).resolves.not.toHaveProperty('scores');
    await expect(submit({ id: 's1', role: 'STUDENT' })).resolves.toEqual(result);
  });

  it('gives a student no physical scores back, whatever the scoring model', async () => {
    const result = { scores: { vision: 55 }, domain: 'physical' };
    const submit = (role: string) =>
      new ResponsesController({ submitAnswer: jest.fn(async () => result) } as any).submitAnswer(
        { activityId: 'a1', optionValue: 1 } as any,
        { id: 's1', role },
      );
    await expect(submit('STUDENT')).resolves.not.toHaveProperty('scores');
    await expect(submit('URF_ADMIN')).resolves.toEqual(result);
  });

  it('passes the Lens page request for the new method on, but never for an EMPLOYER', async () => {
    const submitAnswer = jest.fn(async () => ({
      scores: {},
      domain: 'intelligence',
      scoringModel: 'LEGACY_SUM',
      scoresUpdated: false,
    }));
    const submit = (role: string) =>
      new ResponsesController({ submitAnswer } as any).submitAnswer(
        { activityId: 'a1', optionValue: 1, personId: 's1', scoringModel: 'EVIDENCE_STEP' } as any,
        { id: 'u1', role },
      );
    await expect(submit('EMPLOYER')).rejects.toThrow(ForbiddenException);
    expect(submitAnswer).not.toHaveBeenCalled();

    await expect(submit('PARENT')).resolves.toMatchObject({
      acknowledged: true,
      scoresUpdated: false,
    });
    expect(submitAnswer).toHaveBeenCalledWith(
      'a1',
      1,
      's1',
      undefined,
      expect.objectContaining({ scoringModel: 'EVIDENCE_STEP', respondentRole: 'PARENT' }),
    );
  });
});
