import { readdirSync } from 'fs';
import { join } from 'path';
import { getMetadataArgsStorage } from 'typeorm';

it('maps every table to one entity file only', () => {
  for (const file of readdirSync(__dirname).filter((name) => name.endsWith('.entity.ts'))) {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    require(join(__dirname, file));
  }
  const tables = getMetadataArgsStorage()
    .tables.filter((table) => table.type === 'regular')
    .map((table) => table.name ?? (table.target as { name: string }).name.toLowerCase());
  expect(tables.length).toBeGreaterThan(10);
  expect(tables.filter((name, i) => tables.indexOf(name) !== i)).toEqual([]);
});
