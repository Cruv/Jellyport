import { basename } from 'node:path';
import type { StartFailure } from './contracts.js';
import type { StartFailureCode } from './http/codes.js';

/** Stops the start with a code (C). The text is the code, so nothing private can leak through it. */
export class StartError extends Error implements StartFailure {
  constructor(readonly code: StartFailureCode) {
    super(code);
    this.name = 'StartError';
  }
}

const startFailures: Readonly<Record<StartFailureCode, string>> = {
  key_missing:
    'The existing database is missing its encryption key. Restore jellyport-1.key and jellyport-1.db from the same backup; do not generate a replacement key.',
  key_does_not_fit:
    'The encryption key is damaged or does not fit the database. Restore the matching jellyport-1.db and jellyport-1.key from the same backup. Nothing was changed.',
  database_too_new:
    'The database was written by a newer version of Jellyport. Start that version again, or restore jellyport-1.db and jellyport-1.key from a backup made by this version. Nothing was changed.',
  no_space:
    'There is not enough free space to copy the old database. Free space on the data volume and start again. The old files were not changed.',
  files_changed:
    'The files in the data directory changed while they were being read. Stop every other Jellyport container that uses this directory and start again.',
  demo_folder_refused:
    'Demo mode requires a separate empty data directory. Keep production data in its original directory and disable JELLYPORT_DEMO.',
  demo_data_found:
    'This data directory was made by demo mode and holds invented people. Jellyport does not use it for real: choose another directory, or empty this one and start again. Nothing was changed.',
  flag_invalid:
    'JELLYPORT_DEMO, JELLYPORT_OBSERVE_ONLY and JELLYPORT_SECURE_COOKIE must be true or false. One of them has another value, so Jellyport did not start.',
  already_running:
    'Another Jellyport is already using this data directory. Only one can use it at a time. Stop the other one, or wait until it has stopped, and start again. Nothing was changed.',
  lock_unusable:
    'jellyport-1.lock in the data directory is not the empty file that Jellyport keeps there. Stop every Jellyport that uses this directory, move jellyport-1.lock out of it (Jellyport keeps nothing in that file) and start again. Nothing was changed.',
  data_dir_missing:
    'JELLYPORT_DATA_DIR is not set. Set it to the directory that holds the Jellyport database.',
  allowed_hosts_invalid:
    'JELLYPORT_ALLOWED_HOSTS must contain comma-separated hostnames without schemes, paths, ports, or wildcards.',
};

/** Only the name is compared. The path itself is never repeated. */
function namesOldFile(error: unknown): boolean {
  if (typeof error !== 'object' || error === null || !('path' in error)) return false;
  return ['secret.key', 'jellyport.db', 'jellyport.db-wal'].includes(basename(String(error.path)));
}

/** Startup errors can contain file paths or secrets. Return only fixed, allowlisted diagnostics. */
export function startupFailureDetail(error: unknown): string {
  const code =
    typeof error === 'object' && error !== null && 'code' in error ? error.code : undefined;
  switch (code) {
    case 'EACCES':
    case 'EPERM':
      if (namesOldFile(error))
        return 'Permission denied. The files of the earlier version, secret.key and jellyport.db, must be readable for the configured container user and group. They are only read, never changed.';
      return 'Permission denied. Make the mounted data directory and its existing jellyport-1.db, journal files, jellyport-1.key and jellyport-1.lock owned by the configured container user and group.';
    case 'EROFS':
      return 'The data volume is read-only. Mount the Jellyport data directory with write access.';
    case 'ENOSPC':
      return 'The data volume has no free space. Free space on the host before restarting Jellyport.';
    case 'EADDRINUSE':
      return 'The configured HTTP port is already in use. Stop the conflicting listener or select another container port.';
    case 'EADDRNOTAVAIL':
      return 'The configured HTTP bind address is unavailable. Set HOST to an address available inside the container.';
    case 'ERR_SOCKET_BAD_PORT':
      return 'The configured HTTP port is invalid. Set PORT to a valid port number.';
    case 'ERR_SQLITE_ERROR':
      return 'The database could not be opened or initialized. Check data volume ownership, write access, free space and database integrity.';
  }
  if (typeof code === 'string' && Object.hasOwn(startFailures, code))
    return startFailures[code as StartFailureCode];
  return 'Check the data volume and configuration.';
}
