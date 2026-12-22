import { MigrationInterface, QueryRunner } from 'typeorm';
import { DEFAULT_SCORING_SETTINGS } from '../scoring';

export class EnsureLensPartialStrengthSetting1768500611000 implements MigrationInterface {
  name = 'EnsureLensPartialStrengthSetting1768500611000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `INSERT INTO "settings" ("key", "value")
       VALUES ($1, $2::jsonb)
       ON CONFLICT ("key") DO NOTHING`,
      ['scoring.lensPartialStrength', JSON.stringify(DEFAULT_SCORING_SETTINGS.lensPartialStrength)],
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DELETE FROM "settings" WHERE "key" = $1`, [
      'scoring.lensPartialStrength',
    ]);
  }
}
