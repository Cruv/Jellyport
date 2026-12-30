const safeErrors = new Map([
  [
    'Demo mode requires a separate empty data directory. Production data was not loaded.',
    'Demo mode requires a separate empty data directory. Keep production data in its original directory and disable JELLYPORT_DEMO.',
  ],
  [
    'JELLYPORT_ALLOWED_HOSTS must contain comma-separated hostnames.',
    'JELLYPORT_ALLOWED_HOSTS must contain comma-separated hostnames without schemes, paths, ports, or wildcards.',
  ],
  [
    'The Jellyport database has no encryption key. Restore jellyport-1.key from the same backup.',
    'The existing database is missing its encryption key. Restore jellyport-1.key and jellyport-1.db from the same backup; do not generate a replacement key.',
  ],
  // The next two keys are the exact texts thrown by crypto.ts, which still names the old file.
  [
    'Invalid Jellyport encryption key. Restore the original secret.key from backup.',
    'The encryption key is invalid. Restore the original jellyport-1.key from backup.',
  ],
  [
    'Saved Jellyport secrets could not be decrypted. Restore the matching database and secret.key.',
    'Saved secrets could not be decrypted. Restore the matching jellyport-1.db and jellyport-1.key from backup.',
  ],
]);

/** Startup errors can contain file paths or secrets. Return only fixed, allowlisted diagnostics. */
export function startupFailureDetail(error: unknown): string {
  const code =
    typeof error === 'object' && error !== null && 'code' in error ? error.code : undefined;
  switch (code) {
    case 'EACCES':
    case 'EPERM':
      return 'Permission denied. Make the mounted data directory and its existing jellyport-1.db, journal files and jellyport-1.key owned by the configured container user and group.';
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
  if (error instanceof Error) {
    const safeMessage = safeErrors.get(error.message);
    if (safeMessage) return safeMessage;
  }
  return 'Check the data volume and configuration.';
}
