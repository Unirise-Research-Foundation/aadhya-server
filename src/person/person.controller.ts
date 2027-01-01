import {
  Controller,
  Get,
  Query,
  DefaultValuePipe,
  ParseIntPipe,
  Param,
  ParseUUIDPipe,
  Post,
  Body,
  Put,
  Delete,
  Version,
  UseGuards,
} from '@nestjs/common';
import { PersonService } from './person.service';
import { CreatePersonDto } from './dto/create-person.dto';
import { UpdatePersonDto } from './dto/update-person.dto';
import { ChangeRoleDto } from './dto/change-role.dto';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { RolesGuard } from '../auth/roles.guard';
import { Roles } from '../auth/roles.decorator';
import { PermissionsGuard } from '../access/permissions.guard';
import { RequirePermission } from '../access/require-permission.decorator';

@Controller({
  path: 'persons',
  version: '1',
})
@UseGuards(JwtAuthGuard)
export class PersonController {
  constructor(private readonly personService: PersonService) {}

  @Get('my-children')
  @Version('1')
  @UseGuards(RolesGuard)
  @Roles('TEACHER', 'FACILITATOR', 'PARENT')
  async getMyChildren(@CurrentUser() user: any) {
    return this.personService.getMyChildren(user.id, user.role);
  }

  @Get()
  @Version('1')
  @UseGuards(PermissionsGuard)
  @RequirePermission('settings.edit')
  async getAllPersons(
    @Query('page', new DefaultValuePipe(1), ParseIntPipe) page: number,
    @Query('limit', new DefaultValuePipe(10), ParseIntPipe) limit: number,
  ) {
    return this.personService.getAllPersons(page, limit);
  }

  @Get(':personId')
  @Version('1')
  @UseGuards(PermissionsGuard)
  @RequirePermission('plan.read', { allowSelf: true, personIdSource: 'params' })
  async getPersonById(@Param('personId', new ParseUUIDPipe()) personId: string) {
    return this.personService.getPersonById(personId);
  }

  @Post()
  @Version('1')
  @UseGuards(PermissionsGuard)
  @RequirePermission('settings.edit')
  async createPerson(@Body() dto: CreatePersonDto) {
    return this.personService.createPerson(dto);
  }

  @Put(':personId')
  @Version('1')
  @UseGuards(PermissionsGuard)
  @RequirePermission('settings.edit', { personIdSource: 'params' })
  async updatePerson(
    @Param('personId', new ParseUUIDPipe()) personId: string,
    @Body() updatePersonDto: UpdatePersonDto,
  ) {
    return this.personService.updatePerson(personId, updatePersonDto);
  }

  @Put(':personId/role')
  @Version('1')
  @UseGuards(RolesGuard)
  @Roles('URF_ADMIN')
  async changeRole(
    @Param('personId', new ParseUUIDPipe()) personId: string,
    @Body() dto: ChangeRoleDto,
    @CurrentUser() user: any,
  ) {
    return this.personService.changeRole(personId, dto.role, user.id);
  }

  @Delete(':personId')
  @Version('1')
  @UseGuards(PermissionsGuard)
  @RequirePermission('settings.edit', { personIdSource: 'params' })
  async softDeletePerson(
    @Param('personId', new ParseUUIDPipe()) personId: string,
    @CurrentUser() user: any,
  ) {
    return this.personService.softDeletePerson(personId, user.id);
  }
}
