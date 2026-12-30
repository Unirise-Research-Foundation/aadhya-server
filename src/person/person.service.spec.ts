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

  it('orders people with the same creation time, so no page repeats or skips one', async () => {
    const orders: string[] = [];
    const query: any = { getManyAndCount: async () => [[], 0] };
    for (const step of ['where', 'skip', 'take']) query[step] = () => query;
    query.orderBy = query.addOrderBy = (column: string) => {
      orders.push(column);
      return query;
    };
    mockPersonRepository.createQueryBuilder.mockReturnValueOnce(query);
    await service.getAllPersons(2, 1000);
    expect(orders).toEqual(['person.createdAt', 'person.id']);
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
      { relatedPerson: child, relationType: 'educator' },
      { relatedPerson: child, relationType: 'TEACHER_STUDENT' },
      { relatedPerson: { ...child, id: 'child-3' }, relationType: 'educator' },
      {
        relatedPerson: { ...child, id: 'child-2', deletedAt: new Date() },
        relationType: 'TEACHER_STUDENT',
      },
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
    expect(children.map((c: any) => [c.id, c.hasAccess])).toEqual([
      ['child-1', true],
      ['child-3', false],
    ]);
  });

  it('getMyChildren lists only PARENT_CHILD links for a parent', async () => {
    mockRelationshipsRepository.find.mockResolvedValue([]);
    await service.getMyChildren('parent-1', 'PARENT');
    expect(mockRelationshipsRepository.find.mock.calls[0][0].where).toEqual({
      personId: 'parent-1',
      relationType: In(['PARENT_CHILD']),
      deletedAt: IsNull(),
    });
  });
});
