/**
 * Runs inside the image. Prints what the results of a run depend on, to be kept with them, and
 * looks for each file that the documents or a Compose file start by its name.
 */
import { accessSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

const { node, sqlite } = process.versions;
console.log(`Node ${node}, SQLite ${sqlite}, ${process.platform} ${process.arch}`);
const db = new DatabaseSync(':memory:');
const options = db.prepare('PRAGMA compile_options').all();
db.close();
console.log(options.map(({ compile_options }) => compile_options).join('\n'));
for (const file of [
  'server/index.js',
  'server/reset-auth.js',
  'server/verify-backup-cli.js',
  'server/snapshot-helper.js',
  'client/index.html',
])
  accessSync(`/app/dist/${file}`);
