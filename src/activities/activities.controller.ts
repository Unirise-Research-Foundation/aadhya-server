import {
  Controller,
  ForbiddenException,
  Get,
  Post,
  Query,
  Body,
  Param,
  Patch,
  Delete,
  DefaultValuePipe,
  ParseIntPipe,
  ParseUUIDPipe,
  Version,
  UseGuards,
} from '@nestjs/common';
import { ActivitiesService } from './activities.service';
import { CreateActivityDto } from './dto/create-activity.dto';
import { UpdateActivityDto } from './dto/update-activity.dto';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { PermissionsGuard } from '../access/permissions.guard';
import { normalizeUserRole } from '../access/access.constants';
import { SettingsService } from '../settings/settings.service';
import { RequirePermission } from '../access/require-permission.decorator';

@Controller({
  path: 'activities',
  version: '1',
})
export class ActivitiesController {
  constructor(
    private readonly activitiesService: ActivitiesService,
    private readonly settingsService: SettingsService,
  ) {}

  private async assertMaySeeRawScores(user: any): Promise<void> {
    if (await this.settingsService.hidesRawScoresFrom(user?.role)) {
      throw new ForbiddenException('Scores are not shown here; read the bands from lens results');
    }
  }

  /** Everyone else reads the bands from GET /lens/:personId/physical, under both models. */
  private assertMaySeePhysicalScores(user: any): void {
    if (normalizeUserRole(user?.role) !== 'URF_ADMIN') {
      throw new ForbiddenException('Physical scores are not shown here; read the physical bands');
    }
  }

  @Get()
  @Version('1')
  async getActivities(
    @Query('page', new DefaultValuePipe(1), ParseIntPipe) page: number,
    @Query('limit', new DefaultValuePipe(5), ParseIntPipe) limit: number,
    @Query('assessmentId', new ParseUUIDPipe({ optional: true })) assessmentId?: string,
  ) {
    // Ignore page parameter, only use limit for random activities
    // If assessmentId is provided, filter by assessment (future enhancement)
    return this.activitiesService.getActivities(1, limit, assessmentId);
  }

  @Get('intelligences/:personId')
  @Version('1')
  @UseGuards(JwtAuthGuard, PermissionsGuard)
  @RequirePermission('score.history.read', { allowSelf: true, personIdSource: 'params' })
  async getIntelligences(
    @Param('personId', new ParseUUIDPipe()) personId: string,
    @CurrentUser() user: any,
  ) {
    await this.assertMaySeeRawScores(user);
    return this.activitiesService.getIntelligences(personId);
  }

  @Get('intelligences')
  @Version('1')
  @UseGuards(JwtAuthGuard)
  async getMyIntelligences(@CurrentUser() user: any) {
    await this.assertMaySeeRawScores(user);
    return this.activitiesService.getIntelligences(user.id);
  }

  @Get('physical/:personId')
  @Version('1')
  @UseGuards(JwtAuthGuard, PermissionsGuard)
  @RequirePermission('score.history.read', { allowSelf: true, personIdSource: 'params' })
  async getPhysical(
    @Param('personId', new ParseUUIDPipe()) personId: string,
    @CurrentUser() user: any,
  ) {
    this.assertMaySeePhysicalScores(user);
    return this.activitiesService.getPhysical(personId);
  }

  @Get('physical')
  @Version('1')
  @UseGuards(JwtAuthGuard)
  async getMyPhysical(@CurrentUser() user: any) {
    this.assertMaySeePhysicalScores(user);
    return this.activitiesService.getPhysical(user.id);
  }

  // Entity-based activity CRUD operations
  @Post('entity')
  @Version('1')
  @UseGuards(JwtAuthGuard, PermissionsGuard)
  @RequirePermission('settings.edit')
  async createActivity(@Body() createActivityDto: CreateActivityDto) {
    return await this.activitiesService.createActivity(createActivityDto);
  }

  @Get('entity')
  @Version('1')
  async findAllActivities(
    @Query('assessmentId', new ParseUUIDPipe({ optional: true })) assessmentId?: string,
  ) {
    if (assessmentId) {
      return await this.activitiesService.findActivitiesByAssessment(assessmentId);
    }
    return await this.activitiesService.findAllActivities();
  }

  @Get('entity/:id')
  @Version('1')
  async findOneActivity(@Param('id', new ParseUUIDPipe()) id: string) {
    return await this.activitiesService.findOneActivity(id);
  }

  @Patch('entity/:id')
  @Version('1')
  @UseGuards(JwtAuthGuard, PermissionsGuard)
  @RequirePermission('settings.edit')
  async updateActivity(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() updateActivityDto: UpdateActivityDto,
  ) {
    return await this.activitiesService.updateActivity(id, updateActivityDto);
  }

  @Delete('entity/:id')
  @Version('1')
  @UseGuards(JwtAuthGuard, PermissionsGuard)
  @RequirePermission('settings.edit')
  async removeActivity(@Param('id', new ParseUUIDPipe()) id: string) {
    await this.activitiesService.removeActivity(id);
    return { message: 'Activity deleted successfully' };
  }
}
