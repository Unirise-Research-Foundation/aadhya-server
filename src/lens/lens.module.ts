import { Module } from '@nestjs/common';
import { LensScoringService } from './scoring.service';
import { LensProfileService } from './lens-profile.service';

@Module({
  providers: [LensScoringService, LensProfileService],
  exports: [LensScoringService, LensProfileService],
})
export class LensModule {}
