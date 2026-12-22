import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { In, IsNull } from 'typeorm';
import { PersonService } from './person.service';
import { Person } from '../entities/person.entity';
import { Relationships } from '../entities/relationships.entity';

describe('PersonService', () => {
  let service: PersonService;

  const mockPersonRepository = {
    create: jest.fn(),
    save: jest.fn(),
    find: jest.fn(),
    findOne: jest.fn(),
    preload: jest.fn(),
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
      ],
    }).compile();

    service = module.get<PersonService>(PersonService);
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });

  it('getMyChildren queries Relationships repository via find()', async () => {
    const child = {
      id: 'child-1',
      name: 'Asha',
      username: 'asha_1',
      yob: 2012,
      role: 'STUDENT',
      createdAt: new Date('2026-11-01T00:00:00Z'),
      deletedAt: null,
    };
    // Linked both ways: listed once
    mockRelationshipsRepository.find.mockResolvedValue([
      { relatedPerson: child },
      { relatedPerson: child },
      { relatedPerson: { ...child, id: 'child-2', deletedAt: new Date() } },
    ]);

    const children = await service.getMyChildren('teacher-1');
    expect(mockRelationshipsRepository.find).toHaveBeenCalledWith({
      where: {
        personId: 'teacher-1',
        relationType: In(['TEACHER_STUDENT', 'educator']),
        deletedAt: IsNull(),
      },
      relations: ['relatedPerson'],
    });
    expect(children).toHaveLength(1);
    expect(children[0].id).toBe('child-1');
  });
});
