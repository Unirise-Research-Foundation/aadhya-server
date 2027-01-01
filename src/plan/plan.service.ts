import { Injectable, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { IsNull, Repository } from 'typeorm';
import type { IntelligenceKey, LensDomainCode } from '../constants/intelligence.constants';
import { PHYSICAL_ATTRIBUTES, type PhysicalAttributeKey } from '../constants/physical.constants';
import { Person } from '../entities/person.entity';
import { Physical } from '../entities/physical.entity';
import { LensService, type LensResultEntry } from '../lens/lens.service';
import type { ScoringBand, ScoringModel } from '../scoring';

export interface LivingPlanPhysicalEntry {
  attribute: PhysicalAttributeKey;
  status: 'AVAILABLE' | 'UNDER_RESEARCH';
  /** Only for attributes that have bands, or for URF_ADMIN. */
  band?: ScoringBand;
  bandLabel?: string;
  guidance?: string;
  /** URF_ADMIN, TEACHER and FACILITATOR only. */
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

    const [{ scoringModel, results: intelligences }, physical, physicalResults, allPhysical] =
      await Promise.all([
        this.lensService.getResults(personId, options),
        this.physicalRepository.findOne({ where: { personId } }),
        this.lensService.getPhysicalResults(personId, options),
        // Only URF_ADMIN gets all seven areas; used for the status alone, never sent on
        this.lensService.getPhysicalResults(personId, { ...options, viewerRole: 'URF_ADMIN' }),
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
      // data holds the old scores. Under the new scoring every area of a record has a score
      const hasVal =
        scoringModel === 'EVIDENCE_STEP'
          ? Boolean(physical)
          : raw !== undefined && raw !== null && Number.isFinite(Number(raw));
      const band = allPhysical.results.find((r) => r.attribute === attr)?.band;
      // The old scoring has no bands, so there a stored value is enough
      const available = hasVal && (scoringModel === 'LEGACY_SUM' || band !== 'UNDER_RESEARCH');
      const entry: LivingPlanPhysicalEntry = {
        attribute: attr,
        status: available ? 'AVAILABLE' : 'UNDER_RESEARCH',
      };
      const result = physicalResults.results.find((r) => r.attribute === attr);
      if (result) {
        entry.band = result.band;
        entry.bandLabel = result.bandLabel;
        entry.guidance = result.guidance;
      }
      if (result?.score !== undefined) {
        entry.value = hasVal ? result.score : null;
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
