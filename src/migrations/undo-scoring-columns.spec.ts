import type { QueryRunner } from 'typeorm';
import { AddScoringColumnsToExistingTables1768500603000 } from './1768500603000-AddScoringColumnsToExistingTables';

describe('undoing AddScoringColumnsToExistingTables', () => {
  /** Answers like Postgres: SET NOT NULL fails while a row without an activity exists. */
  const undo = async (rowsWithoutActivity: number) => {
    const statements: string[] = [];
    const query = async (sql: string) => {
      statements.push(sql);
      if (/^\s*SELECT/i.test(sql)) return Array(rowsWithoutActivity).fill({});
      if (/SET NOT NULL/.test(sql) && rowsWithoutActivity > 0) {
        throw new Error('column "activityId" of relation "responses" contains null values');
      }
      return [];
    };
    await new AddScoringColumnsToExistingTables1768500603000().down({
      query,
    } as unknown as QueryRunner);
    return statements.join('\n');
  };

  it('works with sessions or changes by hand stored, and deletes none of them', async () => {
    const sql = await undo(1);
    expect(sql).toMatch(/DROP COLUMN IF EXISTS "code"/);
    expect(sql).not.toMatch(/DELETE|TRUNCATE/i);
  });

  it('makes the activity required again when every answer has one', async () => {
    await expect(undo(0)).resolves.toMatch(/"activityId" SET NOT NULL/);
  });
});
