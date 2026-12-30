import { ConflictException } from '@nestjs/common';
import { AuthService } from './auth.service';

describe('AuthService.register', () => {
  it('refuses the username of a deleted account, which the database still holds', async () => {
    const deleted = { username: 'asha', deletedAt: new Date() };
    const save = jest.fn(async () => {
      throw new Error('duplicate key value violates unique constraint "UQ_person_username"');
    });
    const service = new AuthService(
      {
        findOne: async ({ withDeleted }: any) => (withDeleted ? deleted : null),
        create: (person: any) => person,
        save,
      } as any,
      {} as any,
      {} as any,
    );

    await expect(
      service.register({ username: 'asha', password: 'secret1', name: 'Asha', yob: 2010 }),
    ).rejects.toThrow(ConflictException);
    expect(save).not.toHaveBeenCalled();
  });
});
