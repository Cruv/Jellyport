import { parseArgs } from 'node:util';
import { verifyBackup } from './backup-verification.js';
import { StartError, startupFailureDetail } from './startup.js';

try {
  const { values } = parseArgs({
    options: { backup: { type: 'string' }, receipt: { type: 'string' } },
  });
  if (!values.backup)
    throw new Error(
      'Pass --backup with the offline directory containing jellyport-1.db and jellyport-1.key, or jellyport.db and secret.key from a version before 1.0.',
    );
  // There is no default (decision K of the design). The folder is only compared, never opened.
  const live = process.env.JELLYPORT_DATA_DIR ?? '';
  if (!live.trim()) throw new StartError('data_dir_missing');
  console.log(JSON.stringify(verifyBackup(values.backup, live, values.receipt)));
} catch (error) {
  const systemError = error as NodeJS.ErrnoException;
  console.error(
    error instanceof StartError
      ? startupFailureDetail(error)
      : systemError?.code?.startsWith('ERR_PARSE_ARGS')
        ? 'Usage: node dist/server/verify-backup-cli.js --backup DIRECTORY [--receipt FILE]'
        : systemError?.code
          ? 'A backup or receipt file could not be opened. Check the directory and file permissions.'
          : systemError.message,
  );
  process.exitCode = 1;
}
