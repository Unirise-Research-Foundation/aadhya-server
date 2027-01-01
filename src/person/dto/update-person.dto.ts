import { PartialType, PickType } from '@nestjs/mapped-types';
import { CreatePersonDto } from './create-person.dto';

// No username or password: an update is saved as it comes, so the password would not be hashed
export class UpdatePersonDto extends PartialType(
  PickType(CreatePersonDto, ['name', 'yob'] as const),
) {}
