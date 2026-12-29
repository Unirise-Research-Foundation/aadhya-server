import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { IsNull, Repository } from 'typeorm';
import { canSeeLensNumbers, normalizeUserRole, type UserRole } from '../access/access.constants';
import { AccessService } from '../access/access.service';
import { LensAssessment } from '../entities/lens-assessment.entity';
import { LensConsent } from '../entities/lens-consent.entity';
import { Person } from '../entities/person.entity';
import {
  CompleteLensAssessmentDto,
  LensRespondentRole,
  StartLensAssessmentDto,
  SubmitLensAnswerDto,
} from './dto/lens-assessment.dto';
import { LensInstrumentService } from './lens-instrument.service';
import { ProjectOService } from './project-o.service';
import { LensScoringService } from './scoring.service';
import type { ScoringResult } from './types/instrument';

export interface LensActor {
  id: string;
  role?: string | null;
}

const RESPONDENT_BY_ROLE: Partial<Record<UserRole, LensRespondentRole>> = {
  TEACHER: 'TEACHER',
  FACILITATOR: 'FACILITATOR',
  PARENT: 'PARENT',
  STUDENT: 'SELF',
};

/** Parents and students see bands only, as in the Lens report. */
function resultForRole(result: ScoringResult, role?: string | null) {
  return canSeeLensNumbers(role)
    ? result
    : {
        instrument: result.instrument,
        domains: result.domains.map(({ code, band }) => ({ code, band })),
      };
}

@Injectable()
export class LensAssessmentsService {
  constructor(
    @InjectRepository(LensAssessment)
    private readonly assessmentRepository: Repository<LensAssessment>,
    @InjectRepository(LensConsent)
    private readonly consentRepository: Repository<LensConsent>,
    @InjectRepository(Person)
    private readonly personRepository: Repository<Person>,
    private readonly lensInstrumentService: LensInstrumentService,
    private readonly lensScoringService: LensScoringService,
    private readonly projectOService: ProjectOService,
    private readonly accessService: AccessService,
  ) {}

  async startAssessment(dto: StartLensAssessmentDto, actor: LensActor): Promise<LensAssessment> {
    const seed = this.lensInstrumentService.getInstrumentSeed(dto.instrumentCode);

    const person = await this.personRepository.findOne({
      where: { id: dto.subjectPersonId, deletedAt: IsNull() },
    });
    if (!person) {
      throw new NotFoundException(`Person with ID ${dto.subjectPersonId} not found`);
    }

    const ownStudentId: string | undefined = person.metadata?.studentId?.trim().toUpperCase();
    if (ownStudentId && dto.subjectStudentId && ownStudentId !== dto.subjectStudentId) {
      throw new BadRequestException('subjectStudentId belongs to another student');
    }
    const studentId = ownStudentId || dto.subjectStudentId;
    const consent = studentId
      ? await this.consentRepository.findOne({ where: { studentId, deletedAt: IsNull() } })
      : null;
    this.projectOService.assertAssessmentConsent(
      consent
        ? {
            studentId: consent.studentId,
            school: consent.school,
            scopes: consent.scopes,
            sample: consent.sample,
            withdrawnAt: consent.withdrawnAt,
          }
        : null,
    );

    const assessment = this.assessmentRepository.create({
      instrumentCode: seed.instrument.code,
      instrumentVersion: seed.instrument.version,
      subjectPersonId: dto.subjectPersonId,
      subjectStudentId: studentId ?? null,
      // Only admins may record on behalf of another role
      respondentRole: RESPONDENT_BY_ROLE[normalizeUserRole(actor.role)!] ?? dto.respondentRole,
      observerCode: dto.observerCode,
      language: dto.language ?? 'en',
      schoolName: dto.schoolName ?? null,
      nepStage: dto.nepStage ?? null,
      status: 'in_progress',
      answers: {},
      result: null,
      completedAt: null,
      createdByPersonId: actor.id,
    });

    return await this.assessmentRepository.save(assessment);
  }

  async submitAnswer(dto: SubmitLensAnswerDto, actor: LensActor) {
    const { instrumentCode } = await this.findForActor(dto.assessmentId, actor);
    const seed = this.lensInstrumentService.getInstrumentSeed(instrumentCode);
    const validItem = seed.items.some((item) => item.itemKey === dto.itemKey);
    if (!validItem) {
      throw new BadRequestException(
        `Unknown itemKey ${dto.itemKey} for instrument ${instrumentCode}`,
      );
    }

    this.lensScoringService.pointsForCode(dto.responseCode);

    const saved = await this.changeOpenAssessment(dto.assessmentId, (assessment) => {
      assessment.answers = {
        ...(assessment.answers ?? {}),
        [dto.itemKey]: dto.responseCode,
      };
    });

    return {
      assessmentId: saved.id,
      itemKey: dto.itemKey,
      responseCode: dto.responseCode,
      answeredCount: Object.keys(saved.answers).length,
      totalItems: seed.items.length,
    };
  }

  async completeAssessment(dto: CompleteLensAssessmentDto, actor: LensActor) {
    const { instrumentCode } = await this.findForActor(dto.assessmentId, actor);
    const seed = this.lensInstrumentService.getInstrumentSeed(instrumentCode);

    const saved = await this.changeOpenAssessment(dto.assessmentId, (assessment) => {
      assessment.result = this.lensScoringService.scoreAssessment({
        instrument: seed.instrument,
        items: seed.items,
        answers: assessment.answers ?? {},
        bands: seed.bands,
        options: { allowSkippedItems: false },
      });
      assessment.status = 'completed';
      assessment.completedAt = new Date();
    });

    return {
      assessmentId: saved.id,
      status: saved.status,
      completedAt: saved.completedAt,
      scoring: resultForRole(saved.result!, actor.role),
    };
  }

  async getAssessment(id: string, actor: LensActor) {
    const assessment = await this.findForActor(id, actor);
    return {
      ...assessment,
      result: assessment.result ? resultForRole(assessment.result, actor.role) : null,
    };
  }

  /** Locks the sheet while it changes, so answers sent at the same time are all kept. */
  private async changeOpenAssessment(
    id: string,
    change: (assessment: LensAssessment) => void,
  ): Promise<LensAssessment> {
    return this.assessmentRepository.manager.transaction(async (manager) => {
      const repository = manager.getRepository(LensAssessment);
      const assessment = await repository.findOne({
        where: { id, deletedAt: IsNull() },
        lock: { mode: 'pessimistic_write' },
      });
      if (!assessment) {
        throw new NotFoundException(`Lens assessment with ID ${id} not found`);
      }
      if (assessment.status === 'completed') {
        throw new BadRequestException('Completed Lens assessment cannot be modified');
      }
      change(assessment);
      return repository.save(assessment);
    });
  }

  /** Only the person who started an assessment, or an admin, may open it, and only while linked. */
  private async findForActor(id: string, actor: LensActor): Promise<LensAssessment> {
    const assessment = await this.assessmentRepository.findOne({
      where: { id, deletedAt: IsNull() },
    });
    if (!assessment) {
      throw new NotFoundException(`Lens assessment with ID ${id} not found`);
    }
    const isAdmin = normalizeUserRole(actor.role) === 'URF_ADMIN';
    const access = await this.accessService.checkAccess({
      userId: actor.id,
      role: actor.role,
      action: 'lens.submit',
      targetPersonId: assessment.subjectPersonId,
    });
    if (!access.allowed || (!isAdmin && assessment.createdByPersonId !== actor.id)) {
      throw new ForbiddenException('You can only open Lens assessments that you started');
    }
    return assessment;
  }
}
