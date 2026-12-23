import { invariant, publicError } from '../core/errors.ts';
import { startControl } from './control-startup.ts';

try {
  invariant(process.argv.length === 3 && process.getuid?.() === 1000, 'CONTROL_CONFIG', 'Run the trusted control service as UID1000 with one private configuration-file path.');
  const control = await startControl(process.argv[2]!);
  process.stdout.write('Trusted control listener ready.\n');
  let closing = false;
  const stop = () => {
    if (closing) return; closing = true;
    // The pinned inference SDK may leave internal evidence I/O after cancellation.
    // Terminate this trusted process if bounded cooperative shutdown cannot finish.
    const deadline = setTimeout(() => { process.stderr.write('Control shutdown: DEADLINE\n'); process.exit(1); }, control.shutdownTimeoutMs); deadline.unref();
    void control.close().catch(error => { process.stderr.write(`Control shutdown: ${publicError(error).code}\n`); process.exitCode = 1; }).finally(() => clearTimeout(deadline));
  };
  process.once('SIGINT', stop); process.once('SIGTERM', stop);
} catch (error) { process.stderr.write(`Control startup: ${publicError(error).code}\n`); process.exitCode = 1; }
