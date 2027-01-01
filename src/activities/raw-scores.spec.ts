import { ForbiddenException } from '@nestjs/common';
import { getMetadataArgsStorage } from 'typeorm';
import { Response } from '../entities/response.entity';
import { ResponsesController } from '../responses/responses.controller';
import { ResponsesService } from '../responses/responses.service';
import { SettingsService } from '../settings/settings.service';
import { ActivitiesController } from './activities.controller';

const settingsFor = (model: string) =>
  new SettingsService({ findOne: jest.fn(async () => ({ value: model })) } as any);

describe('Raw scores on the older routes', () => {
  const student = { id: 's1', role: 'STUDENT' };
  const activities = {
    getIntelligences: jest.fn(async () => ({ intelligences: { musical: 55 } })),
    getPhysical: jest.fn(async () => ({ physical: { vision: 55 } })),
  };
  const row = {
    id: 'r1',
    kind: 'ANSWER',
    observerId: 's1',
    answerCode: 2,
    newScore: 55,
    scoreChange: 5,
  } as any;
  const teacherRow = { ...row, id: 'r2', observerId: 't1' };
  const responsesFor = (model: string, rows: any[] = [row]) =>
    new ResponsesService(
      { find: jest.fn(async () => rows) } as any,
      {} as any,
      settingsFor(model),
      {} as any,
      {} as any,
    );

  it('are refused to a student under EVIDENCE_STEP and kept for URF_ADMIN', async () => {
    const controller = new ActivitiesController(activities as any, settingsFor('EVIDENCE_STEP'));
    await expect(controller.getMyIntelligences(student)).rejects.toThrow(ForbiddenException);
    await expect(controller.getMyPhysical(student)).rejects.toThrow(ForbiddenException);
    await expect(controller.getIntelligences('s1', student)).rejects.toThrow(ForbiddenException);
    await expect(controller.getPhysical('s1', student)).rejects.toThrow(ForbiddenException);
    await expect(
      controller.getIntelligences('s1', { id: 'a1', role: 'URF_ADMIN' }),
    ).resolves.toEqual({ intelligences: { musical: 55 } });
  });

  it('stay unchanged under LEGACY_SUM, except physical scores', async () => {
    const controller = new ActivitiesController(activities as any, settingsFor('LEGACY_SUM'));
    await expect(controller.getMyIntelligences(student)).resolves.toBeDefined();
    await expect(controller.getMyPhysical(student)).rejects.toThrow(ForbiddenException);
    await expect(controller.getPhysical('s1', student)).rejects.toThrow(ForbiddenException);
    await expect(
      controller.getPhysical('s1', { id: 'a1', role: 'URF_ADMIN' }),
    ).resolves.toBeDefined();
    await expect(responsesFor('LEGACY_SUM').forViewer([row], student)).resolves.toEqual([row]);
  });

  it("leave only the student's own answers under LEGACY_SUM: no score changes, session notes or answers by others", async () => {
    // As the old scoring stores them: the author is in metadata, and unknown for the oldest rows
    const own = { ...row, observerId: null, metadata: { answeredBy: 's1' } };
    const oldest = { ...own, id: 'r0', metadata: null };
    const byTeacher = { ...own, id: 'r3', metadata: { answeredBy: 't1' } };
    const session = {
      ...row,
      id: 'r4',
      source: 'SESSION',
      observerId: 't1',
      metadata: { note: 'private note' },
    };
    const override = {
      ...row,
      id: 'r5',
      kind: 'OVERRIDE',
      source: 'OVERRIDE',
      observerId: 'a1',
      scoreChange: 30,
      metadata: { reason: 'private reason' },
    };
    const rows = [own, oldest, byTeacher, session, override];
    const service = responsesFor('LEGACY_SUM', rows);

    for (const role of ['STUDENT', 'PARENT', 'TEACHER', 'FACILITATOR']) {
      await expect(service.forViewer(rows, { id: 's1', role })).resolves.toEqual([own, oldest]);
    }
    await expect(service.getPersonStats('s1', 'STUDENT')).resolves.toMatchObject({
      totalResponses: 2,
      totalScoreGained: 10,
    });
    await expect(service.forViewer(rows, { id: 'a1', role: 'URF_ADMIN' })).resolves.toEqual(rows);
    await expect(service.getPersonStats('s1', 'URF_ADMIN')).resolves.toMatchObject({
      totalResponses: 5,
    });
  });

  it('are added up as numbers, although the database sends decimals as text', async () => {
    const fromDatabase = (field: string, value: string) => {
      const column = getMetadataArgsStorage().columns.find(
        (c) => c.target === Response && c.propertyName === field,
      );
      const transformer = column?.options.transformer as { from: (v: string) => unknown };
      return transformer ? transformer.from(value) : value;
    };
    const rows = ['5.00', '-2.50'].map((value) => ({
      ...row,
      previousScore: fromDatabase('previousScore', '50.00'),
      newScore: fromDatabase('newScore', '55.00'),
      scoreChange: fromDatabase('scoreChange', value),
    }));
    expect(rows[0]).toMatchObject({ previousScore: 50, newScore: 55 });
    await expect(
      responsesFor('LEGACY_SUM', rows).getPersonStats('s1', 'URF_ADMIN'),
    ).resolves.toMatchObject({ totalScoreGained: 2.5 });
  });

  it('keep physical scores and new-method Lens answers from a student under LEGACY_SUM', async () => {
    const service = responsesFor('LEGACY_SUM');
    const physicalRow = { ...row, domain: 'physical' };
    const lensRow = { ...teacherRow, source: 'LENS' };
    const [shown, ...others] = await service.forViewer([physicalRow, lensRow], student);
    expect(others).toEqual([]);
    expect(shown).not.toHaveProperty('newScore');
    expect(shown).not.toHaveProperty('scoreChange');
    await expect(
      service.forViewer([physicalRow, lensRow], { id: 'a1', role: 'URF_ADMIN' }),
    ).resolves.toEqual([physicalRow, lensRow]);
  });

  it("and answers by other people are removed from a student's own record under EVIDENCE_STEP", async () => {
    const service = responsesFor('EVIDENCE_STEP');
    await expect(service.forViewer([row, teacherRow], student)).resolves.toEqual([
      { id: 'r1', kind: 'ANSWER', observerId: 's1', answerCode: 2 },
    ]);
    await expect(service.getPersonStats('s1', 'STUDENT')).resolves.not.toHaveProperty(
      'totalScoreGained',
    );
  });

  it("show an admin's own progress with one method's answers only, also after a switch back", async () => {
    const admin = { id: 'a1', role: 'URF_ADMIN' };
    const oldAnswer = { ...row, id: 'old', observerId: null, metadata: { answeredBy: 'a1' } };
    const newAnswer = { ...row, id: 'new', observerId: 'a1', source: 'LENS', newScore: 78 };
    const override = { ...newAnswer, id: 'change', kind: 'OVERRIDE', source: 'OVERRIDE' };
    const rows = [oldAnswer, newAnswer, override];

    for (const [model, shown] of [
      ['LEGACY_SUM', oldAnswer],
      ['EVIDENCE_STEP', newAnswer],
      ['LEGACY_SUM', oldAnswer],
    ] as const) {
      const controller = new ResponsesController(responsesFor(model, rows));
      await expect(controller.getMyResponses(admin)).resolves.toEqual([shown]);
    }
  });
});
