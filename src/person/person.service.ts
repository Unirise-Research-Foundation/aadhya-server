import { ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Person } from '../entities/person.entity';
import { Relationships } from '../entities/relationships.entity';
import { In, IsNull, Repository } from 'typeorm';
import { normalizeUserRole, type UserRole } from '../access/access.constants';
import { CreatePersonDto } from './dto/create-person.dto';
import { UpdatePersonDto } from './dto/update-person.dto';

@Injectable()
export class PersonService {
  constructor(
    @InjectRepository(Person)
    private readonly personRepository: Repository<Person>,
    @InjectRepository(Relationships)
    private readonly relationshipsRepository: Repository<Relationships>,
  ) {}

  async getAllPersons(page: number, limit: number): Promise<any> {
    const [data, total] = await this.personRepository
      .createQueryBuilder('person')
      .where('person.deletedAt IS NULL')
      .orderBy('person.createdAt', 'DESC')
      .skip((page - 1) * limit)
      .take(limit)
      .getManyAndCount();

    return {
      data,
      total,
      page,
      limit,
    };
  }

  async getPersonById(personId: string): Promise<any> {
    const person = await this.personRepository
      .createQueryBuilder('person')
      .where('person.id = :personId', { personId })
      .andWhere('person.deletedAt IS NULL')
      .getOne();

    if (!person) {
      throw new NotFoundException(`Person with ID ${personId} not found.`);
    }

    return person;
  }

  async createPerson(dto: CreatePersonDto): Promise<any> {
    const newPerson = this.personRepository.create(dto); // creates a new person entity object
    const savedPerson = await this.personRepository.save(newPerson); // saves the person entity object to DB

    return {
      id: savedPerson.id,
      name: savedPerson.name,
      yob: savedPerson.yob,
    };
  }

  async updatePerson(personId: string, updateData: UpdatePersonDto) {
    const person = await this.personRepository.preload({
      id: personId,
      ...updateData,
    });

    if (!person || person.deletedAt) {
      throw new NotFoundException(`Person with id ${personId} not found`);
    }

    return this.personRepository.save(person);
  }

  async changeRole(personId: string, role: UserRole, adminId: string) {
    // Keeps at least one URF_ADMIN: nobody can remove their own admin role
    // (Postgres matches uuids in any letter case, so compare them that way)
    if (personId.toLowerCase() === adminId.toLowerCase()) {
      throw new ForbiddenException('You cannot change your own role');
    }

    const result = await this.personRepository.update(
      { id: personId, deletedAt: IsNull() },
      { role },
    );
    if (!result.affected) {
      throw new NotFoundException(`Person with id ${personId} not found`);
    }

    return { id: personId, role };
  }

  async softDeletePerson(personId: string): Promise<any> {
    const person = await this.personRepository.findOne({
      where: { id: personId, deletedAt: IsNull() },
    });

    if (!person) {
      throw new NotFoundException(`Person with id ${personId} not found or already deleted`);
    }

    person.deletedAt = new Date();
    await this.personRepository.save(person);

    const successMsg = `Person with id ${personId} has been soft deleted.`;
    return successMsg;
  }

  async getMyChildren(personId: string, role?: string): Promise<any> {
    const relationships = await this.relationshipsRepository.find({
      where: {
        personId,
        // 'educator' links predate the access rules: listed, but they grant no access to scores
        relationType: In(
          normalizeUserRole(role) === 'PARENT' ? ['PARENT_CHILD'] : ['TEACHER_STUDENT', 'educator'],
        ),
        deletedAt: IsNull(),
      },
      relations: ['relatedPerson'],
    });

    // Keyed by id: a student can have both an old and a new link
    const students = new Map<string, Person>();
    const withAccess = new Set<string>();
    for (const { relatedPerson, relationType } of relationships) {
      if (relatedPerson && !relatedPerson.deletedAt) {
        students.set(relatedPerson.id, relatedPerson);
        if (relationType !== 'educator') {
          withAccess.add(relatedPerson.id);
        }
      }
    }
    return [...students.values()].map((person) => ({
      id: person.id,
      name: person.name,
      username: person.username,
      yob: person.yob,
      role: person.role,
      createdAt: person.createdAt,
      hasAccess: withAccess.has(person.id),
    }));
  }
}
