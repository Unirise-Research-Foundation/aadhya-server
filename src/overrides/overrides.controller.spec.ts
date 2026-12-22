import { ForbiddenException } from '@nestjs/common';
import * as bcrypt from 'bcrypt';
import { AuthService } from '../auth/auth.service';
import { OverridesController } from './overrides.controller';

describe('OverridesController password re-check', () => {
  const user = { id: 'admin-1', role: 'URF_ADMIN' };

  const build = () => {
    const person = { id: user.id, password: bcrypt.hashSync('right', 4) };
    const queryBuilder: any = {
      addSelect: () => queryBuilder,
      where: () => queryBuilder,
      getOne: async () => person,
    };
    const authService = new AuthService(
      { createQueryBuilder: () => queryBuilder } as any,
      {} as any,
      {} as any,
    );
    const overrides = { apply: jest.fn(), confirm: jest.fn(), reject: jest.fn() };
    return { controller: new OverridesController(overrides as any, authService), overrides };
  };

  it.each(['apply', 'confirm'] as const)('%s needs the correct password', async (action) => {
    const { controller, overrides } = build();

    await expect(controller[action]('o1', { password: 'wrong' }, user)).rejects.toThrow(
      ForbiddenException,
    );
    expect(overrides[action]).not.toHaveBeenCalled();

    await controller[action]('o1', { password: 'right' }, user);
    expect(overrides[action]).toHaveBeenCalledWith('o1', user);
  });
});
