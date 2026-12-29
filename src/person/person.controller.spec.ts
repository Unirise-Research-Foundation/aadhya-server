import { ConflictException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import * as bcrypt from 'bcrypt';
import { validate } from 'class-validator';
import { AccessService } from '../access/access.service';
import { RolesGuard } from '../auth/roles.guard';
import { ChangeRoleDto } from './dto/change-role.dto';
import { CreatePersonDto } from './dto/create-person.dto';
import { UpdatePersonDto } from './dto/update-person.dto';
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

  describe('POST /persons', () => {
    const body = { name: 'Asha', yob: 2012, username: 'asha_1', password: 'secret1' };

    it('stores everything the table needs, with the password hashed and not sent back', async () => {
      mockPersonRepository.findOne.mockResolvedValueOnce(null);
      mockPersonRepository.create.mockImplementationOnce((data) => data);
      mockPersonRepository.save.mockImplementationOnce(async (data) => ({ id: 'p1', ...data }));

      await expect(controller.createPerson(body)).resolves.toEqual({
        id: 'p1',
        name: 'Asha',
        yob: 2012,
        username: 'asha_1',
        role: 'STUDENT',
      });
      const stored = mockPersonRepository.save.mock.calls[0][0];
      expect(stored).toMatchObject({ name: 'Asha', yob: 2012, username: 'asha_1' });
      await expect(bcrypt.compare('secret1', stored.password)).resolves.toBe(true);
    });

    it('answers 409 when the username is taken, also by a deleted account', async () => {
      mockPersonRepository.findOne.mockResolvedValueOnce({ id: 'p0' });
      await expect(controller.createPerson(body)).rejects.toThrow(ConflictException);
      expect(mockPersonRepository.findOne).toHaveBeenCalledWith({
        where: { username: 'asha_1' },
        withDeleted: true,
      });
      expect(mockPersonRepository.save).not.toHaveBeenCalled();
    });

    it('needs a username and password, which PUT /persons/:personId does not accept', async () => {
      const errors = (dto: object, payload: object) =>
        validate(Object.assign(dto, payload), { whitelist: true, forbidNonWhitelisted: true });
      await expect(errors(new CreatePersonDto(), body)).resolves.toHaveLength(0);
      const missing = await errors(new CreatePersonDto(), { name: 'Asha', yob: 2012 });
      expect(missing.map((error) => error.property)).toEqual(['username', 'password']);
      await expect(errors(new UpdatePersonDto(), { name: 'Asha' })).resolves.toHaveLength(0);
      await expect(errors(new UpdatePersonDto(), { password: 'secret2' })).resolves.toHaveLength(1);
    });
  });

  it('DELETE /persons/:personId refuses to delete your own account', async () => {
    mockPersonRepository.findOne.mockResolvedValue({ id: 'admin' });
    for (const id of ['admin', 'ADMIN']) {
      await expect(controller.softDeletePerson(id, { id: 'admin' })).rejects.toThrow(
        ForbiddenException,
      );
    }
    expect(mockPersonRepository.save).not.toHaveBeenCalled();
    await expect(controller.softDeletePerson('p1', { id: 'admin' })).resolves.toContain('p1');
    mockPersonRepository.findOne.mockReset();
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
