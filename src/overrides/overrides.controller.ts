import {
  Body,
  Controller,
  Get,
  Param,
  ParseUUIDPipe,
  Post,
  UseGuards,
  Version,
} from '@nestjs/common';
import { PermissionsGuard } from '../access/permissions.guard';
import { RequirePermission } from '../access/require-permission.decorator';
import { AuthService } from '../auth/auth.service';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import {
  ConfirmPasswordDto,
  CreateOverrideRequestDto,
  RejectOverrideRequestDto,
} from './dto/create-override-request.dto';
import { OverridesService } from './overrides.service';

@Controller({
  path: 'overrides',
  version: '1',
})
@UseGuards(JwtAuthGuard, PermissionsGuard)
export class OverridesController {
  constructor(
    private readonly overridesService: OverridesService,
    private readonly authService: AuthService,
  ) {}

  @Post()
  @Version('1')
  @RequirePermission('override.request', { personIdSource: 'body' })
  async createRequest(@Body() dto: CreateOverrideRequestDto, @CurrentUser() user: any) {
    const request = await this.overridesService.createRequest(dto, user.id);
    return this.overridesService.forViewer(request, user.role);
  }

  @Get('person/:personId')
  @Version('1')
  @RequirePermission('override.request', { personIdSource: 'params' })
  async listForPerson(
    @Param('personId', new ParseUUIDPipe()) personId: string,
    @CurrentUser() user: any,
  ) {
    const requests = await this.overridesService.listForPerson(personId);
    return Promise.all(requests.map((row) => this.overridesService.forViewer(row, user.role)));
  }

  @Post(':id/apply')
  @Version('1')
  @RequirePermission('override.apply.raise')
  async apply(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() dto: ConfirmPasswordDto,
    @CurrentUser() user: any,
  ) {
    await this.authService.confirmPassword(user.id, dto.password);
    return this.overridesService.apply(id, { id: user.id, role: user.role });
  }

  @Post(':id/confirm')
  @Version('1')
  @RequirePermission('override.apply.lower')
  async confirm(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() dto: ConfirmPasswordDto,
    @CurrentUser() user: any,
  ) {
    await this.authService.confirmPassword(user.id, dto.password);
    return this.overridesService.confirm(id, { id: user.id, role: user.role });
  }

  @Post(':id/reject')
  @Version('1')
  @RequirePermission('override.apply.raise')
  async reject(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() dto: RejectOverrideRequestDto,
    @CurrentUser() user: any,
  ) {
    return this.overridesService.reject(id, { id: user.id, role: user.role }, dto);
  }
}
