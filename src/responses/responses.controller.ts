import {
  Controller,
  ForbiddenException,
  Get,
  Post,
  Body,
  Param,
  Query,
  ParseUUIDPipe,
  UseGuards,
  Version,
} from '@nestjs/common';
import { normalizeUserRole } from '../access/access.constants';
import { PermissionsGuard } from '../access/permissions.guard';
import { RequirePermission } from '../access/require-permission.decorator';
import { ResponsesService } from './responses.service';
import { CreateResponseDto } from './dto/create-response.dto';
import { SubmitAnswerDto } from '../activities/dto/submit-answer.dto';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import type { RespondentRole } from '../scoring';

@Controller({
  path: 'responses',
  version: '1',
})
@UseGuards(JwtAuthGuard)
export class ResponsesController {
  constructor(private readonly responsesService: ResponsesService) {}

  @Post()
  @Version('1')
  @UseGuards(PermissionsGuard)
  @RequirePermission('settings.edit')
  async create(@Body() createResponseDto: CreateResponseDto) {
    return await this.responsesService.create(createResponseDto);
  }

  @Post('submit-answer')
  @Version('1')
  @UseGuards(PermissionsGuard)
  @RequirePermission('lens.submit', { personIdSource: 'body', defaultToSelfIfMissing: true })
  async submitAnswer(@Body() submitAnswerDto: SubmitAnswerDto, @CurrentUser() user: any) {
    const callerId: string = user?.id ?? user?.sub;
    const callerRole = normalizeUserRole(user?.role);
    if (!callerId || !callerRole) {
      throw new ForbiddenException('Authenticated user role is required');
    }

    const targetPersonId = submitAnswerDto.personId ?? callerId;
    if (callerRole === 'STUDENT' && targetPersonId !== callerId) {
      throw new ForbiddenException('Students may only submit answers for themselves');
    }

    // observerId is always the authenticated user; only URF_ADMIN may submit on behalf of another observer (audited)
    let observerId = callerId;
    let delegatedObserver = false;
    if (submitAnswerDto.observerId && submitAnswerDto.observerId !== callerId) {
      if (callerRole !== 'URF_ADMIN') {
        throw new ForbiddenException(
          'Only URF_ADMIN may submit answers on behalf of another observer',
        );
      }
      observerId = submitAnswerDto.observerId;
      delegatedObserver = true;
    }

    // respondentRole is derived on the server from caller role / link type, never trusted from body for non-admins
    let respondentRole: RespondentRole;
    if (callerRole === 'STUDENT') {
      respondentRole = 'STUDENT';
    } else if (callerRole === 'TEACHER' || callerRole === 'FACILITATOR') {
      respondentRole =
        typeof user?.rawRole === 'string' && user.rawRole.trim().toUpperCase() === 'FACILITATOR'
          ? 'FACILITATOR'
          : 'TEACHER';
    } else if (callerRole === 'PARENT') {
      respondentRole = 'PARENT';
    } else if (callerRole === 'URF_ADMIN') {
      respondentRole =
        submitAnswerDto.respondentRole ?? (targetPersonId === callerId ? 'STUDENT' : 'TEACHER');
    } else {
      throw new ForbiddenException('Role is not permitted to submit answers');
    }

    // profileHidden is settable only by URF_ADMIN, TEACHER or FACILITATOR
    const maySetProfileHidden =
      callerRole === 'URF_ADMIN' || callerRole === 'TEACHER' || callerRole === 'FACILITATOR';
    if (submitAnswerDto.profileHidden !== undefined && !maySetProfileHidden) {
      throw new ForbiddenException('Only URF_ADMIN, TEACHER or FACILITATOR may set profileHidden');
    }

    const result = await this.responsesService.submitAnswer(
      submitAnswerDto.activityId,
      submitAnswerDto.optionValue,
      targetPersonId,
      submitAnswerDto.timeSpentSeconds,
      {
        respondentRole,
        observerId,
        profileHidden: maySetProfileHidden ? submitAnswerDto.profileHidden : undefined,
        recordedBy: callerId,
        delegatedObserver,
        scoringModel: submitAnswerDto.scoringModel,
      },
    );

    // Someone answering about another person never gets that person's scores back,
    // and physical scores go to nobody but URF_ADMIN here
    if (
      callerRole !== 'URF_ADMIN' &&
      (result.scoringModel !== undefined ||
        targetPersonId !== callerId ||
        result.domain === 'physical')
    ) {
      return {
        acknowledged: true,
        domain: result.domain,
        visitId: result.visitId,
        visitClosed: result.visitClosed,
        scoringModel: result.scoringModel,
        ...(result.scoresUpdated === false ? { scoresUpdated: false } : {}),
      };
    }

    return result;
  }

  @Get()
  @Version('1')
  @UseGuards(PermissionsGuard)
  @RequirePermission('score.history.read', { allowSelf: true, personIdSource: 'query' })
  async findAll(
    @Query('personId', new ParseUUIDPipe({ optional: true })) personId?: string,
    @Query('activityId', new ParseUUIDPipe({ optional: true })) activityId?: string,
    @Query('limit') limit?: number,
    @Query('offset') offset?: number,
    @CurrentUser() user?: any,
  ) {
    const rows = await this.responsesService.findAll({ personId, activityId, limit, offset });
    return await this.responsesService.forViewer(rows, user);
  }

  @Get('my-responses')
  @Version('1')
  @UseGuards(PermissionsGuard)
  @RequirePermission('lens.submit', {
    allowSelf: true,
    personIdSource: 'query',
    defaultToSelfIfMissing: true,
  })
  async getMyResponses(
    @CurrentUser() user: any,
    @Query('personId', new ParseUUIDPipe({ optional: true })) personId?: string,
    @Query('scoringModel') scoringModel?: string,
  ) {
    const callerId: string = user.id ?? user.sub;
    // The Lens page asks for its own answers, also while the old scoring is on
    const forLens = scoringModel === 'EVIDENCE_STEP';
    if (forLens || (personId && personId !== callerId)) {
      return await this.responsesService.findOwnAnswersAbout(
        personId ?? callerId,
        callerId,
        forLens,
      );
    }
    const rows = await this.responsesService.findByPerson(callerId);
    return await this.responsesService.forViewer(rows, user);
  }

  @Get('my-stats')
  @Version('1')
  async getMyStats(@CurrentUser() user: any) {
    return await this.responsesService.getPersonStats(user.id ?? user.sub, user.role);
  }

  @Get(':id')
  @Version('1')
  @UseGuards(PermissionsGuard)
  @RequirePermission('score.history.read')
  async findOne(@Param('id', ParseUUIDPipe) id: string) {
    return await this.responsesService.findOne(id);
  }

  @Get('person/:personId')
  @Version('1')
  @UseGuards(PermissionsGuard)
  @RequirePermission('score.history.read', { allowSelf: true, personIdSource: 'params' })
  async findByPerson(@Param('personId', ParseUUIDPipe) personId: string, @CurrentUser() user: any) {
    const rows = await this.responsesService.findByPerson(personId);
    return await this.responsesService.forViewer(rows, user);
  }

  @Get('activity/:activityId')
  @Version('1')
  @UseGuards(PermissionsGuard)
  @RequirePermission('score.history.read')
  async findByActivity(@Param('activityId', ParseUUIDPipe) activityId: string) {
    return await this.responsesService.findByActivity(activityId);
  }

  @Get('person/:personId/stats')
  @Version('1')
  @UseGuards(PermissionsGuard)
  @RequirePermission('score.history.read', { allowSelf: true, personIdSource: 'params' })
  async getPersonStats(
    @Param('personId', ParseUUIDPipe) personId: string,
    @CurrentUser() user: any,
  ) {
    return await this.responsesService.getPersonStats(personId, user?.role);
  }
}
