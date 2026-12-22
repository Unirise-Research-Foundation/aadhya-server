import { MigrationInterface, QueryRunner } from 'typeorm';
import { DEFAULT_ROLE_PERMISSIONS } from '../access/access.constants';
import { DEFAULT_SETTINGS_VALUES } from '../settings/settings.schema';

const NEW_SETTINGS = [
  'lens.viewDifferenceLimit',
  'access.facilitatorAsTeacher',
  'twinworks.physicalMinimums',
] as const;

export class AddFacilitatorRoleAndLensViewSettings1768500612000 implements MigrationInterface {
  name = 'AddFacilitatorRoleAndLensViewSettings1768500612000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    for (const key of NEW_SETTINGS) {
      await queryRunner.query(
        `INSERT INTO "settings" ("key", "value")
         VALUES ($1, $2::jsonb)
         ON CONFLICT ("key") DO NOTHING`,
        [key, JSON.stringify(DEFAULT_SETTINGS_VALUES[key])],
      );
    }

    for (const row of DEFAULT_ROLE_PERMISSIONS.filter((r) => r.role === 'FACILITATOR')) {
      await queryRunner.query(
        `INSERT INTO "role_permissions" ("role", "action", "scope")
         VALUES ($1, $2, $3)
         ON CONFLICT ("role", "action") DO NOTHING`,
        [row.role, row.action, row.scope],
      );
    }

    // Parents and students may now read their own Lens bands
    await queryRunner.query(
      `UPDATE "role_permissions" SET "scope" = 'OWN_CHILD'
       WHERE "role" = 'PARENT' AND "action" = 'lens.read' AND "scope" = 'NONE'`,
    );
    await queryRunner.query(
      `UPDATE "role_permissions" SET "scope" = 'SELF'
       WHERE "role" = 'STUDENT' AND "action" = 'lens.read' AND "scope" = 'NONE'`,
    );
    await queryRunner.query(
      `INSERT INTO "link_type_permissions" ("linkType", "action", "active")
       VALUES ('PARENT_CHILD', 'lens.read', true)
       ON CONFLICT ("linkType", "action") DO NOTHING`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `DELETE FROM "link_type_permissions" WHERE "linkType" = 'PARENT_CHILD' AND "action" = 'lens.read'`,
    );
    await queryRunner.query(
      `UPDATE "role_permissions" SET "scope" = 'NONE'
       WHERE "role" IN ('PARENT', 'STUDENT') AND "action" = 'lens.read'`,
    );
    await queryRunner.query(`DELETE FROM "role_permissions" WHERE "role" = 'FACILITATOR'`);
    for (const key of NEW_SETTINGS) {
      await queryRunner.query(`DELETE FROM "settings" WHERE "key" = $1`, [key]);
    }
  }
}
