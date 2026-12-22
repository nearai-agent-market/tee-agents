import type { IncomingMessage, RequestListener } from 'node:http';
import { isDeepStrictEqual } from 'node:util';
import { invariant, publicError } from '../core/errors.ts';
import { identifier, positiveInteger } from '../core/validate.ts';
import type { CheckpointRef, OperationGuard } from '../core/contracts.ts';
import type { FileCheckpointStore } from '../storage/checkpoints.ts';
import type { OperatorAuthenticator } from './operator.ts';
import type { ControlStore } from './store.ts';

async function input(request: IncomingMessage) {
  invariant(request.method === 'POST' && request.url === '/v1/operator/checkpoints/observe', 'INVALID_REQUEST', 'Checkpoint observation requires the exact POST route.', 400);
  invariant(request.headers['content-type']?.split(';')[0] === 'application/json', 'CONTENT_TYPE', 'Expected application/json.', 415);
  const chunks: Buffer[] = []; let size = 0;
  for await (const chunk of request) {
    size += chunk.length; invariant(size <= 20 * 1024, 'BODY_TOO_LARGE', 'Checkpoint observation exceeds its byte limit.', 413); chunks.push(Buffer.from(chunk));
  }
  let value: unknown;
  try { value = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { invariant(false, 'INVALID_JSON', 'Invalid JSON.', 400); }
  invariant(value && typeof value === 'object' && !Array.isArray(value), 'INVALID_REQUEST', 'Expected checkpoint observation parameters.', 400);
  const row = value as Record<string, unknown>;
  invariant(Object.keys(row).length === 5 && Object.keys(row).every(key => ['tenantId', 'threadId', 'generation', 'checkpointId', 'paths'].includes(key)), 'INVALID_REQUEST', 'Checkpoint observation requires an exact scope, generation, checkpoint ID and path selection.', 400);
  const scope = { tenantId: identifier(row.tenantId as string), threadId: identifier(row.threadId as string) };
  const generation = positiveInteger(row.generation as number, Number.MAX_SAFE_INTEGER), checkpointId = identifier(row.checkpointId as string);
  invariant(Array.isArray(row.paths) && row.paths.length <= 16, 'INVALID_PATHS', 'Select at most 16 exact workspace paths.', 400);
  const paths = row.paths as unknown[];
  for (const path of paths) invariant(typeof path === 'string' && path.startsWith('workspace/') && path.length <= 1034 && !/[\\\x00-\x1f\x7f*?\[\]{}]/.test(path)
    && path.split('/').length <= 33 && path.split('/').every(part => part !== '' && part !== '.' && part !== '..'), 'INVALID_PATHS', 'Only exact relative workspace file paths are supported.', 400);
  invariant(new Set(paths).size === paths.length, 'INVALID_PATHS', 'Duplicate workspace paths are not supported.', 400);
  return { scope, generation, checkpointId, paths: paths as string[] };
}

/** Observes validated supervisor snapshot metadata, never live files or confidential contents. */
export function createOperatorCheckpointHandler(options: {
  auth: OperatorAuthenticator; store: ControlStore; files: Pick<FileCheckpointStore, 'exportManifest' | 'parseManifest'>; signal: AbortSignal;
}): RequestListener {
  return (request, response) => {
    void (async () => {
      options.auth.authenticate(request.headers.authorization);
      const { scope, generation, checkpointId, paths } = await input(request), { store } = options;
      const epoch = store.authority.epoch, original = store.getThread(scope);
      invariant(original.generation === generation, 'CHECKPOINT_MISMATCH', 'The observed thread generation changed.', 409);
      const checkpoint = store.latestCheckpoint(scope);
      invariant(checkpoint && checkpoint.id === checkpointId, 'CHECKPOINT_MISMATCH', 'Only the current committed checkpoint can be observed.', 409);
      const lease = original.status === 'active' ? store.currentLease(scope) : store.suspendedWorker(scope)?.lease;
      invariant(lease && ['active', 'suspended'].includes(original.status), 'CHECKPOINT_UNSETTLED', 'Checkpoint observation requires a settled assignment.', 409);
      const assertCurrent = () => {
        options.signal.throwIfAborted();
        invariant(store.authority.epoch === epoch && !store.authority.contains(scope), 'THREAD_DELETED', 'Checkpoint observation authority is no longer active.', 410);
        const thread = store.getThread(scope), current = store.latestCheckpoint(scope);
        invariant(thread.generation === generation && thread.status === original.status && thread.workerId === original.workerId && thread.activeOperations === 0 && !thread.needsCheckpoint
          && isDeepStrictEqual(current, checkpoint), 'CHECKPOINT_MISMATCH', 'Thread state or committed checkpoint changed during observation.', 409);
        if (original.status === 'active') { store.assertLease(lease); store.assertWorkerBinding(lease); invariant(store.workerStatus(lease.workerId) === 'leased', 'CHECKPOINT_UNSETTLED', 'Worker assignment is not active.', 409); }
        else store.assertSuspended(lease, checkpoint);
        store.getBackupReceipt(checkpoint); // Also rejects terminal tombstones; no receipt paths are returned.
      };
      assertCurrent();
      const guard: OperationGuard = { signal: options.signal, assertActive: async () => { assertCurrent(); } };
      const manifest = options.files.parseManifest(await options.files.exportManifest(checkpoint, guard), checkpoint);
      const requestedFiles = paths.map(path => {
        const file = manifest.files.find(file => file.root === 'workspace' && file.path === path.slice('workspace/'.length));
        invariant(file, 'CHECKPOINT_FILE_NOT_FOUND', 'An explicitly requested workspace file is absent from the checkpoint.', 404);
        return { path, digest: `sha256:${file.digest}`, bytes: file.bytes };
      });
      const select = (value: CheckpointRef) => ({ id: value.id, digest: value.digest, generation: value.generation, packageDigest: value.packageDigest, imageDigest: value.imageDigest, bytes: value.bytes });
      const encoded = JSON.stringify({ schema: 'tee-agents/operator-checkpoint@1', ...scope, threadGeneration: generation, checkpoint: select(checkpoint), requestedFiles });
      invariant(Buffer.byteLength(encoded) <= 24 * 1024, 'OPERATOR_LIMIT', 'Checkpoint observation exceeds its bounded response.');
      assertCurrent(); // Synchronous final guard: no await between scope/epoch/deletion check and output.
      response.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' }).end(encoded);
    })().catch(error => {
      const safe = publicError(error);
      if (!response.headersSent) response.writeHead(safe.status, { 'content-type': 'application/json', 'cache-control': 'no-store' }).end(JSON.stringify({ error: { code: safe.code, message: safe.message } })); else response.destroy();
    });
  };
}
