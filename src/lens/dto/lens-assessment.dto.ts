import {
  IsInt,
  IsNotEmpty,
  IsOptional,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min,
} from 'class-validator';
import { ID_FORMAT_REGEX } from '../project-o.service';

export const LENS_RESPONDENT_ROLES = ['SELF', 'TEACHER', 'PARENT', 'FACILITATOR'] as const;
export type LensRespondentRole = (typeof LENS_RESPONDENT_ROLES)[number];

export const LENS_LANGUAGES = ['en', 'mr', 'kok'] as const;
export type LensLanguageCode = (typeof LENS_LANGUAGES)[number];

export const LENS_NEP_STAGES = [
  'Foundational',
  'Preparatory',
  'Middle',
  'Secondary',
  'Post-Secondary',
] as const;
export type LensNepStage = (typeof LENS_NEP_STAGES)[number];

export class StartLensAssessmentDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(32)
  instrumentCode: string;

  @IsString()
  @IsNotEmpty()
  subjectPersonId: string;

  @IsOptional()
  @IsString()
  @Matches(ID_FORMAT_REGEX, {
    message: 'subjectStudentId must match STATE-RTO-SCHOOL-SERIAL-CHECK',
  })
  subjectStudentId?: string;

  @IsString()
  @IsNotEmpty()
  respondentRole: LensRespondentRole;

  @IsString()
  @IsNotEmpty()
  @MaxLength(16)
  observerCode: string;

  @IsOptional()
  @IsString()
  language?: LensLanguageCode = 'en';

  @IsOptional()
  @IsString()
  @MaxLength(120)
  schoolName?: string;

  @IsOptional()
  @IsString()
  nepStage?: LensNepStage;
}

export class SubmitLensAnswerDto {
  @IsString()
  @IsNotEmpty()
  assessmentId: string;

  @IsString()
  @IsNotEmpty()
  activityId: string;

  @IsInt()
  @Min(1)
  @Max(5)
  responseCode: number;
}

export class CompleteLensAssessmentDto {
  @IsString()
  @IsNotEmpty()
  assessmentId: string;
}
