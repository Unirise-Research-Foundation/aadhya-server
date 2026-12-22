import { ForbiddenException, NotFoundException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { validate } from 'class-validator';
import { AccessService } from '../access/access.service';
import { RolesGuard } from '../auth/roles.guard';
import { ChangeRoleDto } from './dto/change-role.dto';
import { PersonController } from './person.controller';
import { PersonService } from './person.service';
import { Person } from '../entities/person.entity';
import { Relationships } from '../entities/relationships.entity';

describe('PersonController', () => {
  let controller: PersonController;

  const mockPersonRepository = {
    create: jest.fn(),
    save: jest.fn(),
    find: jest.fn(),
    findOne: jest.fn(),
    preload: jest.fn(),
    update: jest.fn(),
    createQueryBuilder: jest.fn(() => ({
      where: jest.fn().mockReturnThis(),
      andWhere: jest.fn().mockReturnThis(),
      orderBy: jest.fn().mockReturnThis(),
      skip: jest.fn().mockReturnThis(),
      take: jest.fn().mockReturnThis(),
      getOne: jest.fn(),
      getManyAndCount: jest.fn(),
    })),
  };

  const mockRelationshipsRepository = {
    create: jest.fn(),
    save: jest.fn(),
    find: jest.fn(),
    findOne: jest.fn(),
  };

  beforeEach(async () => {
    jest.clearAllMocks();
    const module: TestingModule = await Test.createTestingModule({
      controllers: [PersonController],
      providers: [
        PersonService,
        {
          provide: getRepositoryToken(Person),
          useValue: mockPersonRepository,
        },
        {
          provide: getRepositoryToken(Relationships),
          useValue: mockRelationshipsRepository,
        },
        {
          provide: AccessService,
          useValue: { checkAccess: jest.fn() },
        },
      ],
    }).compile();

    controller = module.get<PersonController>(PersonController);
  });

  it('should be defined', () => {
    expect(controller).toBeDefined();
  });

  describe('PUT /persons/:personId/role', () => {
    it('sets the role of another account and reports a missing one', async () => {
      mockPersonRepository.update.mockResolvedValueOnce({ affected: 1 });
      await expect(
        controller.changeRole('p1', { role: 'FACILITATOR' }, { id: 'admin' }),
      ).resolves.toEqual({ id: 'p1', role: 'FACILITATOR' });
      expect(mockPersonRepository.update).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'p1' }),
        {
          role: 'FACILITATOR',
        },
      );

      mockPersonRepository.update.mockResolvedValueOnce({ affected: 0 });
      await expect(
        controller.changeRole('gone', { role: 'FACILITATOR' }, { id: 'admin' }),
      ).rejects.toThrow(NotFoundException);
    });

    it('refuses to change your own role', async () => {
      mockPersonRepository.update.mockClear();
      await expect(
        controller.changeRole('admin', { role: 'TEACHER' }, { id: 'admin' }),
      ).rejects.toThrow(ForbiddenException);
      await expect(
        controller.changeRole('ADMIN', { role: 'TEACHER' }, { id: 'admin' }),
      ).rejects.toThrow(ForbiddenException);
      expect(mockPersonRepository.update).not.toHaveBeenCalled();
    });

    it('is open to URF_ADMIN only and accepts only known roles', async () => {
      const guard = new RolesGuard(new Reflector());
      const allowed = (role: string) =>
        guard.canActivate({
          getHandler: () => PersonController.prototype.changeRole,
          getClass: () => PersonController,
          switchToHttp: () => ({ getRequest: () => ({ user: { role } }) }),
        } as any);
      expect(allowed('URF_ADMIN')).toBe(true);
      for (const role of ['TEACHER', 'FACILITATOR', 'PARENT', 'STUDENT', 'EMPLOYER']) {
        expect(allowed(role)).toBe(false);
      }

      const errors = (role: unknown) => validate(Object.assign(new ChangeRoleDto(), { role }));
      await expect(errors('FACILITATOR')).resolves.toHaveLength(0);
      await expect(errors('admin')).resolves.toHaveLength(1);
      await expect(errors(undefined)).resolves.toHaveLength(1);
    });
  });
});
