import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { Activity } from '../entities/activity.entity';
import { Assessment } from '../entities/assessment.entity';
import { Intelligence } from '../entities/intelligence.entity';
import { LensAssessment } from '../entities/lens-assessment.entity';
import { LensConsent } from '../entities/lens-consent.entity';
import { Person } from '../entities/person.entity';
import { Physical } from '../entities/physical.entity';
import { Response } from '../entities/response.entity';
import { SettingsModule } from '../settings/settings.module';
import { LensAssessmentsController } from './lens-assessments.controller';
import { LensAssessmentsService } from './lens-assessments.service';
import { LensController } from './lens.controller';
import { LensInstrumentService } from './lens-instrument.service';
import { LensSeedService } from './lens-seed.service';
import { LensService } from './lens.service';
import { ProjectOService } from './project-o.service';
import { LensScoringService } from './scoring.service';

@Module({
  imports: [
    TypeOrmModule.forFeature([
      Assessment,
      Activity,
      Response,
      Intelligence,
      LensAssessment,
      LensConsent,
      Person,
      Physical,
    ]),
    SettingsModule,
  ],
  controllers: [LensController, LensAssessmentsController],
  providers: [
    LensSeedService,
    LensService,
    LensInstrumentService,
    LensAssessmentsService,
    LensScoringService,
    ProjectOService,
  ],
  exports: [LensSeedService, LensService],
})
export class LensModule {}
