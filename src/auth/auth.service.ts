import {
  ConflictException,
  ForbiddenException,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import * as bcrypt from 'bcrypt';
import { normalizeUserRole } from '../access/access.constants';
import { Person } from '../entities/person.entity';
import { SettingsService } from '../settings/settings.service';
import { LoginDto } from './dto/login.dto';
import { RegisterDto } from './dto/register.dto';

@Injectable()
export class AuthService {
  constructor(
    @InjectRepository(Person)
    private personRepository: Repository<Person>,
    private jwtService: JwtService,
    private settingsService: SettingsService,
  ) {}

  async register(registerDto: RegisterDto) {
    const { username, password, name, yob } = registerDto;

    // The database keeps usernames unique, deleted accounts included
    const existingUser = await this.personRepository.findOne({
      where: { username },
      withDeleted: true,
    });

    if (existingUser) {
      throw new ConflictException('Username already exists');
    }

    // Hash password
    const hashedPassword = await bcrypt.hash(password, 10);

    // Create new user with default STUDENT role
    const newPerson = this.personRepository.create({
      username,
      password: hashedPassword,
      name,
      yob,
      role: 'STUDENT',
    });

    const savedPerson = await this.personRepository.save(newPerson);
    const normalizedRole = normalizeUserRole(savedPerson.role) ?? savedPerson.role;

    // Generate JWT token
    const payload = { sub: savedPerson.id, username: savedPerson.username, role: normalizedRole };
    const access_token = this.jwtService.sign(payload);

    return {
      access_token,
      user: {
        id: savedPerson.id,
        username: savedPerson.username,
        name: savedPerson.name,
        yob: savedPerson.yob,
        role: normalizedRole,
      },
    };
  }

  async login(loginDto: LoginDto) {
    const { username, password } = loginDto;

    // Find user
    const person = await this.personRepository
      .createQueryBuilder('person')
      .addSelect('person.password')
      .where('person.username = :username', { username })
      .getOne();

    if (!person) {
      throw new UnauthorizedException('Invalid credentials');
    }

    // Verify password
    const isPasswordValid = await bcrypt.compare(password, person.password);

    if (!isPasswordValid) {
      throw new UnauthorizedException('Invalid credentials');
    }

    const normalizedRole = normalizeUserRole(person.role) ?? person.role;

    // Generate JWT token
    const payload = { sub: person.id, username: person.username, role: normalizedRole };
    const access_token = this.jwtService.sign(payload);

    return {
      access_token,
      user: {
        id: person.id,
        username: person.username,
        name: person.name,
        yob: person.yob,
        role: normalizedRole,
      },
    };
  }

  /** Re-check the signed-in user's password. 403, not 401: the session itself is still valid. */
  async confirmPassword(userId: string, password: string): Promise<void> {
    const person = await this.personRepository
      .createQueryBuilder('person')
      .addSelect('person.password')
      .where('person.id = :userId', { userId })
      .getOne();

    if (!person || !(await bcrypt.compare(password, person.password))) {
      throw new ForbiddenException('Password is incorrect');
    }
  }

  async validateUser(userId: string) {
    const person = await this.personRepository.findOne({
      where: { id: userId },
    });

    if (!person) {
      throw new UnauthorizedException('User not found');
    }

    const normalizedRole = normalizeUserRole(person.role) ?? person.role;
    const actsAsTeacher =
      normalizedRole === 'FACILITATOR' &&
      (await this.settingsService.get('access.facilitatorAsTeacher'));

    return {
      id: person.id,
      username: person.username,
      name: person.name,
      yob: person.yob,
      role: actsAsTeacher ? 'TEACHER' : normalizedRole,
      rawRole: person.role,
    };
  }
}
