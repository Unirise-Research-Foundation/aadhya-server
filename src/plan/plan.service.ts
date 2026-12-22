import { Injectable, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { IsNull, Repository } from 'typeorm';
import { normalizeUserRole } from '../access/access.constants';
import type { IntelligenceKey, LensDomainCode } from '../constants/intelligence.constants';
import { PHYSICAL_ATTRIBUTES, type PhysicalAttributeKey } from '../constants/physical.constants';
import { Person } from '../entities/person.entity';
import { Physical } from '../entities/physical.entity';
import { LensService, type LensResultEntry } from '../lens/lens.service';
import type { ScoringBand, ScoringModel } from '../scoring';

export interface LivingPlanPhysicalEntry {
  attribute: PhysicalAttributeKey;
  status: 'AVAILABLE' | 'UNDER_RESEARCH';
  value?: number | null;
}

export interface LivingPlanResponse {
  personId: string;
  personName: string;
  readOnly: true;
  scoringModel: ScoringModel;
  intelligences: LensResultEntry[];
  topStrengths: Array<{
    key: IntelligenceKey;
    domainCode: LensDomainCode;
    band: ScoringBand;
    bandLabel: string;
    guidance: string;
  }>;
  reCheckNeeded: IntelligenceKey[];
  physical: LivingPlanPhysicalEntry[];
}

@Injectable()
export class PlanService {
  constructor(
    @InjectRepository(Person)
    private readonly personRepository: Repository<Person>,
    @InjectRepository(Physical)
    private readonly physicalRepository: Repository<Physical>,
    private readonly lensService: LensService,
  ) {}

  async getLivingPlan(
    personId: string,
    options?: { viewerRole?: string; now?: Date },
  ): Promise<LivingPlanResponse> {
    const person = await this.personRepository.findOne({
      where: { id: personId, deletedAt: IsNull() },
    });
    if (!person) {
      throw new NotFoundException(`Person with ID ${personId} not found`);
    }

    const isUrfAdmin = normalizeUserRole(options?.viewerRole) === 'URF_ADMIN';
    const [{ scoringModel, results: intelligences }, physical] = await Promise.all([
      this.lensService.getResults(personId, options),
      this.physicalRepository.findOne({ where: { personId } }),
    ]);

    const topStrengths = intelligences
      .filter((i) => i.top3)
      .map((i) => ({
        key: i.key,
        domainCode: i.domainCode,
        band: i.band,
        bandLabel: i.bandLabel,
        guidance: i.guidance,
      }));

    const reCheckNeeded = intelligences.filter((i) => i.reCheckDue).map((i) => i.key);

    const physicalEntries: LivingPlanPhysicalEntry[] = PHYSICAL_ATTRIBUTES.map((attr) => {
      const raw = physical?.data?.[attr];
      const hasVal = raw !== undefined && raw !== null && Number.isFinite(Number(raw));
      const entry: LivingPlanPhysicalEntry = {
        attribute: attr,
        status: hasVal ? 'AVAILABLE' : 'UNDER_RESEARCH',
      };
      if (isUrfAdmin) {
        entry.value = hasVal ? Number(raw) : null;
      }
      return entry;
    });

    return {
      personId: person.id,
      personName: person.name,
      readOnly: true,
      scoringModel,
      intelligences,
      topStrengths,
      reCheckNeeded,
      physical: physicalEntries,
    };
  }
}
