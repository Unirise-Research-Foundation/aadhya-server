import { IsIn } from 'class-validator';
import { USER_ROLES, type UserRole } from '../../access/access.constants';

export class ChangeRoleDto {
  @IsIn(USER_ROLES)
  role: UserRole;
}
