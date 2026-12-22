import { ValidationPipe } from '@nestjs/common';
import { AssessmentsService } from './assessments.service';
import { CreateAssessmentDto } from './dto/create-assessment.dto';
import { UpdateAssessmentDto } from './dto/update-assessment.dto';

describe('Assessment details', () => {
  // Same options as main.ts: unknown fields are refused
  const pipe = new ValidationPipe({
    whitelist: true,
    forbidNonWhitelisted: true,
    transform: true,
  });
  const form = { name: 'Lens', description: 'About you', introduction: 'Hello', conclusion: '' };

  it('accepts the introduction and conclusion on add and on edit', async () => {
    await expect(
      pipe.transform(form, { type: 'body', metatype: CreateAssessmentDto }),
    ).resolves.toEqual(form);
    await expect(
      pipe.transform({ conclusion: 'Bye' }, { type: 'body', metatype: UpdateAssessmentDto }),
    ).resolves.toEqual({ conclusion: 'Bye' });
  });

  it('saves empty text when they are left out', async () => {
    const repository = { create: jest.fn((x) => x), save: jest.fn(async (x) => x) };
    const service = new AssessmentsService(repository as any);
    await expect(service.create({ name: 'Lens', description: 'About you' })).resolves.toEqual({
      name: 'Lens',
      description: 'About you',
      introduction: '',
      conclusion: '',
    });
  });
});
