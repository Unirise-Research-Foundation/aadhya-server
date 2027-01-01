import { ActivitiesService } from './activities.service';

describe('ActivitiesService', () => {
  it('moves an activity to another assessment', async () => {
    const [first, second] = [{ id: 'a1' }, { id: 'a2' }];
    const save = jest.fn(async (activity: any) => activity);
    const service = new ActivitiesService(
      {} as any,
      {} as any,
      {
        findOne: async () => ({ id: 'act', assessmentId: 'a1', assessment: first, metadata: {} }),
        save,
      } as any,
      { findOne: async () => second } as any,
      {} as any,
    );

    await service.updateActivity('act', { assessmentId: 'a2' } as any);
    // TypeORM saves the ID of the loaded relation and ignores assessmentId beside it
    expect(save.mock.calls[0][0]).toMatchObject({ assessmentId: 'a2', assessment: second });
  });
});
