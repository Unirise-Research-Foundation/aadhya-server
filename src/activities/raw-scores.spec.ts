import { ForbiddenException } from '@nestjs/common';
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
  const responsesFor = (model: string) =>
    new ResponsesService(
      { find: jest.fn(async () => [row]) } as any,
      {} as any,
      {} as any,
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
    await expect(responsesFor('LEGACY_SUM').forViewer([row, teacherRow], student)).resolves.toEqual(
      [row, teacherRow],
    );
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
});
