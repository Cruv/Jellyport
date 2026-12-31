/**
 * Calls everybody who listens. One that throws stops neither the others nor whoever tells them. Its
 * error is thrown again on its own, so that it is seen as what it is: an uncaught error of a screen.
 */
export function tell(listeners: ReadonlySet<() => void>): void {
  for (const listener of [...listeners])
    try {
      listener();
    } catch (error) {
      queueMicrotask(() => {
        throw error;
      });
    }
}
