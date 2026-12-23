import { DstackClient } from '@phala/dstack-sdk';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { invariant, publicError } from '../core/errors.ts';
import { identifier } from '../core/validate.ts';
import { hex } from '../providers/attestation.ts';
import { createWorkerBootstrap, type WorkerBootstrapOptions } from './worker-bootstrap.ts';
import { runBoundedCommand } from '../worker/processes.ts';
import { verifyGuestNetworkBoundary } from '../worker/network-preflight.ts';
import { issueLocalServiceIdentity } from './identity.ts';
import { startWorkerWithDiagnostics } from './worker-startup.ts';
import { validateWorkerBootstrapConfiguration, workerEnvironmentDigest } from './worker-config.ts';

// Called only by the measured dedicated-CVM entrypoint after firewall setup.
try {
  invariant(process.getuid?.() === 1000, 'GUEST_UID', 'Worker supervisor requires its fixed unprivileged mount identity.');
  const encoded = process.env.TEE_WORKER_BOOTSTRAP, bootstrapId = process.env.TEE_BOOTSTRAP_ID;
  // Initial creation deliberately has no configuration; no listener or agent starts.
  invariant(encoded && encoded.length <= 1024 * 1024 && bootstrapId, 'BOOTSTRAP_PENDING', 'Worker awaits its sealed bootstrap configuration.', 503);
  const environmentDigest = workerEnvironmentDigest(bootstrapId, encoded);
  delete process.env.TEE_WORKER_BOOTSTRAP; delete process.env.TEE_BOOTSTRAP_ID;
  identifier(bootstrapId);
  const raw = validateWorkerBootstrapConfiguration(JSON.parse(encoded));
  const port = raw.port;
  // dstack persists this encrypted data path; sibling Docker binds use the same host path.
  const base = '/dstack/persistent/tee-agents-worker';
  await mkdir(base, {recursive:true,mode:0o700});
  const dstack = new DstackClient(raw.dstackEndpoint, {timeoutMs:10000});
  const instanceId = hex(Buffer.from((await dstack.info()).instance_id).toString('hex'),20);
  const identity = await issueLocalServiceIdentity({directory:join(base,'tls'),hostname:`${instanceId}-${port}s.${raw.gatewayDomain}`,rootSpkiSha256:raw.tlsRootSpkiSha256 as string,dstackEndpoint:raw.dstackEndpoint});
  const inputConnections = raw.connections as WorkerBootstrapOptions['connections'];
  invariant(inputConnections && typeof inputConnections === 'object' && Object.keys(inputConnections).length === 4, 'BOOTSTRAP_CONFIG', 'All trusted service destinations are required.');
  const connections = {} as WorkerBootstrapOptions['connections'];
  for (const kind of ['authority','packages','storage','gateway'] as const) {
    const connection = inputConnections[kind];
    invariant(connection && typeof connection === 'object' && !Object.hasOwn(connection,'clientIdentity') && !Object.hasOwn(connection,'signal'), 'BOOTSTRAP_CONFIG', 'Upstream identities belong to the supervisor.');
    connections[kind] = {...connection,ca:connection.ca ?? identity.ca};
  }
  const options: WorkerBootstrapOptions = {
    workerId:raw.workerId as string,bootstrapId,environmentDigest,expectedInstanceId:instanceId,imageDigest:raw.imageDigest as string,image:raw.image,
    network:'tee-runtime',identity:identity.identity,certificatePath:identity.certificatePath,dstackEndpoint:raw.dstackEndpoint,
    paths:{registryRoot:join(base,'packages'),stateRoot:join(base,'state'),rpcJournalDirectory:join(base,'rpc'),factoryJournalDirectory:join(base,'factory'),checkpointRoot:join(base,'snapshots')},
    relay:{host:'172.30.0.1',port:4301,origin:'http://172.30.0.1:4301'},connections,modelProfiles:raw.modelProfiles as WorkerBootstrapOptions['modelProfiles'],
    ...(raw.requestTimeoutMs === undefined ? {} : {requestTimeoutMs:raw.requestTimeoutMs as number}),
    ...(raw.turnTimeoutMs === undefined ? {} : {turnTimeoutMs:raw.turnTimeoutMs}),
  };
  // Public identity metadata only; no key, prompt, source or capability is logged.
  await writeFile(join(base,'bootstrap-status.json'),JSON.stringify({bootstrapId,instanceId,workerId:raw.workerId,hostname:identity.hostname}),{mode:0o600});
  const lifetime = new AbortController();
  const abort = () => lifetime.abort();
  process.once('SIGINT', abort); process.once('SIGTERM', abort);
  const worker = await startWorkerWithDiagnostics({
    receipt: { workerId: raw.workerId, bootstrapId, environmentDigest, instanceId, imageDigest: raw.imageDigest },
    identity: identity.identity, certificatePath: identity.certificatePath, dstackEndpoint: raw.dstackEndpoint, port, signal: lifetime.signal,
    pullImage: async () => {
      const pulled = await runBoundedCommand('docker', ['--host=unix:///var/run/docker.sock', 'pull', raw.image], 300_000);
      invariant(pulled.code === 0, 'RUNTIME_IMAGE', 'Cannot preload the approved runtime image.', 503);
    },
    checkNetwork: () => verifyGuestNetworkBoundary(raw.image), createWorker: () => createWorkerBootstrap(options),
  });
  if (worker.ready) process.stdout.write('Sealed worker bootstrap ready.\n');
  else process.exitCode = 1;
  let closing = false;
  const stop = () => {if(closing)return;closing=true;void worker.close().catch(error=>{process.stderr.write(`Worker shutdown: ${publicError(error).code}\n`);process.exitCode=1;});};
  process.once('SIGINT',stop);process.once('SIGTERM',stop);
  if (lifetime.signal.aborted) stop();
} catch(error) {process.stderr.write(`Worker bootstrap: ${publicError(error).code}\n`);process.exitCode=1;}
