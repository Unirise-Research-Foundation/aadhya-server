import {
  Body,
  Controller,
  Get,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  UseGuards,
  Version,
} from '@nestjs/common';
import { PermissionsGuard } from '../access/permissions.guard';
import { RequirePermission } from '../access/require-permission.decorator';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import {
  CompleteLensAssessmentDto,
  StartLensAssessmentDto,
  SubmitLensAnswerDto,
} from './dto/lens-assessment.dto';
import { LensAssessmentsService } from './lens-assessments.service';
import { LensInstrumentService } from './lens-instrument.service';

/** ZERO_FLOOR_V1 questionnaire. Its records stay in lens_assessments and never feed the shared scores. */
@Controller({
  path: 'lens',
  version: '1',
})
@UseGuards(JwtAuthGuard)
export class LensAssessmentsController {
  constructor(
    private readonly lensInstrumentService: LensInstrumentService,
    private readonly lensAssessmentsService: LensAssessmentsService,
  ) {}

  @Get('instruments/:code')
  @Version('1')
  getInstrument(@Param('code') code: string, @Query('lang') lang?: string) {
    return this.lensInstrumentService.getLocalizedInstrument(code, lang);
  }

  @Post('assessments/start')
  @Version('1')
  @UseGuards(PermissionsGuard)
  @RequirePermission('lens.submit', { personIdSource: 'body', personIdField: 'subjectPersonId' })
  async startAssessment(@Body() dto: StartLensAssessmentDto, @CurrentUser() user: any) {
    return await this.lensAssessmentsService.startAssessment(dto, user);
  }

  // The routes below only carry an assessment id, so the service checks access to its subject
  @Post('assessments/answer')
  @Version('1')
  async submitAnswer(@Body() dto: SubmitLensAnswerDto, @CurrentUser() user: any) {
    return await this.lensAssessmentsService.submitAnswer(dto, user);
  }

  @Post('assessments/complete')
  @Version('1')
  async completeAssessment(@Body() dto: CompleteLensAssessmentDto, @CurrentUser() user: any) {
    return await this.lensAssessmentsService.completeAssessment(dto, user);
  }

  @Get('assessments/:id')
  @Version('1')
  async findOne(@Param('id', new ParseUUIDPipe()) id: string, @CurrentUser() user: any) {
    return await this.lensAssessmentsService.getAssessment(id, user);
  }
}
