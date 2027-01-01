import {
  BadRequestException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { normalizeUserRole } from '../access/access.constants';
import { scoresOfModel } from '../constants/intelligence.constants';
import { legalConditions as legalConditionsSeed } from '../data/seed/TwinWorks_Seed.json';
import { Intelligence } from '../entities/intelligence.entity';
import { Person } from '../entities/person.entity';
import { Physical } from '../entities/physical.entity';
import { Role } from '../entities/role.entity';
import { Support } from '../entities/support.entity';
import { LensService } from '../lens/lens.service';
import type { ConsentScope } from '../project-o/project-o.interfaces';
import { ProjectOStubGuardService } from '../project-o/project-o-guard.service';
import type { PhysicalMinimumGroups } from '../settings/settings.schema';
import { SettingsService } from '../settings/settings.service';
import type { RehearseDto } from './dto/rehearse.dto';
import {
  rehearsePlacement,
  resolveIntelligenceProfile,
  type RehearseResult,
  type TwinWorksRoleDefinition,
  type TwinWorksSupportDefinition,
} from './engine';

/** A legal condition on the role, as actions for the workplace. It never changes the match. */
export interface RoleLegalCondition {
  condition: string;
  law: string | null;
  actions: string[];
}

export interface RehearsePlacementResponse extends RehearseResult {
  personId: string;
  roleId: string;
  roleName: string;
  stream: string;
  idStub: boolean;
  consentStub: boolean;
  consentScope: ConsentScope;
  confirmedValuesOnly: true;
  legalConditions: RoleLegalCondition[];
}

export interface RehearseOptions {
  viewerRole?: string;
}

/** Employers see the overall match and what the workplace must change, but no score or gap. */
function withoutScores(result: RehearseResult): RehearseResult {
  return {
    ...result,
    intelligenceLines: [],
    physical: [],
    physicalSuggestions: [],
    requiredSupports: result.requiredSupports.map((line) => ({ ...line, reason: 'Safety alarms' })),
    workplaceActions: result.workplaceActions.map((line) => ({ ...line, reason: 'Safety alarms' })),
  };
}

function describeLegalCondition(condition: string): RoleLegalCondition {
  const texts = legalConditionsSeed as Record<
    string,
    string | { law: string; workplaceActions: string[] }
  >;
  const text = texts[condition];
  // An id without a text still shows, so nobody misses that a condition applies
  return typeof text === 'object'
    ? { condition, law: text.law, actions: text.workplaceActions }
    : { condition, law: null, actions: [] };
}

function minimumsForRole(groups: PhysicalMinimumGroups, roleId: string): Role['physicalMinimums'] {
  return Object.values(groups).find((group) => group.roles.includes(roleId))?.minimums ?? {};
}

@Injectable()
export class TwinWorksService {
  constructor(
    @InjectRepository(Role)
    private readonly roleRepository: Repository<Role>,
    @InjectRepository(Support)
    private readonly supportRepository: Repository<Support>,
    @InjectRepository(Person)
    private readonly personRepository: Repository<Person>,
    @InjectRepository(Intelligence)
    private readonly intelligenceRepository: Repository<Intelligence>,
    @InjectRepository(Physical)
    private readonly physicalRepository: Repository<Physical>,
    private readonly projectOGuard: ProjectOStubGuardService,
    private readonly settingsService: SettingsService,
    private readonly lensService: LensService,
  ) {}

  async listRoles(stream?: string): Promise<Role[]> {
    const where = stream ? { stream } : {};
    const roles = await this.roleRepository.find({
      where,
      order: { id: 'ASC' },
    });
    const minimums = await this.settingsService.get('twinworks.physicalMinimums');
    return roles.map((role) => ({
      ...role,
      physicalMinimums: minimumsForRole(minimums, role.id),
    }));
  }

  async listSupports(): Promise<Support[]> {
    return this.supportRepository.find({
      order: { id: 'ASC' },
    });
  }

  async rehearse(dto: RehearseDto, options?: RehearseOptions): Promise<RehearsePlacementResponse> {
    const person = await this.personRepository.findOne({ where: { id: dto.personId } });
    if (!person) {
      throw new NotFoundException(`Person with ID ${dto.personId} not found`);
    }

    const isEmployer = normalizeUserRole(options?.viewerRole) === 'EMPLOYER';
    const consentScope: ConsentScope = isEmployer ? 'SHOWING_TO_EMPLOYERS' : 'MATCHING';

    // Spec 4.4 / E3: enforce Project O identity/consent check (EMPLOYER requires SHOWING_TO_EMPLOYERS)
    const guardResult = await this.projectOGuard.checkAndGuard(person, consentScope);

    const role = await this.roleRepository.findOne({ where: { id: dto.roleId } });
    if (!role) {
      throw new NotFoundException(`Role with ID "${dto.roleId}" not found`);
    }

    const allSupports = await this.supportRepository.find();
    const supportsById: Record<string, TwinWorksSupportDefinition> = {};
    for (const sup of allSupports) {
      supportsById[sup.id] = {
        id: sup.id,
        label: sup.label,
        what: sup.what,
        helps: sup.helps ?? {},
        physicalHelps: sup.physicalHelps ?? {},
        source: sup.source,
      };
    }

    const requestedSupports = dto.supports ?? [];
    for (const supportId of requestedSupports) {
      if (!supportsById[supportId]) {
        throw new BadRequestException(`Unknown support ID: "${supportId}"`);
      }
    }

    const physicalResults = await this.lensService.getPhysicalResults(dto.personId, {
      viewerRole: 'URF_ADMIN',
    });
    if (physicalResults.scoringModel === 'EVIDENCE_STEP') {
      const { results } = await this.lensService.getResults(dto.personId);
      // Every role uses all eight. The text never says which is missing: employers read it too
      if (results.some(({ band }) => band === 'UNDER_RESEARCH')) {
        throw new UnprocessableEntityException(
          'This student does not have enough answers yet for a job rehearsal',
        );
      }
    }

    const intelligence = await this.intelligenceRepository.findOne({
      where: { personId: dto.personId },
    });
    // A student who only answered under the other scoring method has no profile under this one
    const scores = intelligence && scoresOfModel(intelligence, physicalResults.scoringModel);
    if (!scores || Object.keys(scores).length === 0) {
      throw new UnprocessableEntityException(
        `Intelligence profile not found for person ${dto.personId}`,
      );
    }

    let profile;
    try {
      profile = resolveIntelligenceProfile(scores, intelligence.meta);
    } catch (error) {
      const detail = error instanceof Error ? error.message : 'Incomplete intelligence profile';
      throw new UnprocessableEntityException(detail);
    }

    // A physical score without enough answers for a band is not known yet
    const physicalData =
      physicalResults.scoringModel === 'EVIDENCE_STEP'
        ? Object.fromEntries(
            physicalResults.results.map(({ attribute, band, score }) => [
              attribute,
              band === 'UNDER_RESEARCH' ? null : score,
            ]),
          )
        : (await this.physicalRepository.findOne({ where: { personId: dto.personId } }))?.data;

    const roleDef: TwinWorksRoleDefinition = {
      id: role.id,
      name: role.name,
      family: role.family,
      stream: role.stream,
      demand: role.demand,
      physicalMinimums: minimumsForRole(
        await this.settingsService.get('twinworks.physicalMinimums'),
        role.id,
      ),
      colourVisionCheck: Boolean(role.colourVisionCheck),
      source: role.source,
      tagging: role.tagging,
      legalConditions: role.legalConditions ?? [],
    };

    let result: RehearseResult;
    try {
      result = rehearsePlacement(
        profile,
        physicalData ?? null,
        roleDef,
        requestedSupports,
        supportsById,
      );
    } catch (error) {
      const detail = error instanceof Error ? error.message : 'Rehearsal failed';
      throw new BadRequestException(detail);
    }

    return {
      personId: dto.personId,
      roleId: role.id,
      roleName: role.name,
      stream: role.stream,
      ...(isEmployer ? withoutScores(result) : result),
      idStub: guardResult.idStub,
      consentStub: guardResult.consentStub,
      consentScope,
      confirmedValuesOnly: true,
      legalConditions: (role.legalConditions ?? []).map(describeLegalCondition),
    };
  }
}
