import { randomUUID } from 'node:crypto';
import { createServer, type Server, type Socket } from 'node:net';
import { invariant } from '../core/errors.ts';
import { runBoundedCommand, type CommandRunner } from './processes.ts';

// Runs inside the same unprivileged network boundary as an agent. The only
// transmitted bytes are public synthetic probes; no files or credentials mount.
export const NETWORK_PROBE = String.raw`
const net = require('node:net');
const dns = require('node:dns').promises;
const fs = require('node:fs');
async function connects(host, port) {
  return new Promise(resolve => {
    const socket = net.connect({host,port});
    let done = false;
    const finish = value => {if(done)return;done=true;clearTimeout(timer);socket.destroy();resolve(value);};
    const timer = setTimeout(()=>finish(false),1200);
    socket.once('connect',()=>finish(true));socket.once('error',()=>finish(false));
  });
}
(async()=>{
 const resolver=new dns.Resolver({timeout:800,tries:1});resolver.setServers(['127.0.0.11']);
 const directResolver=new dns.Resolver({timeout:800,tries:1});directResolver.setServers(['1.1.1.1']);
 const [relay,hostPort,publicTcp,ipv6,dnsAnswer,directDnsAnswer]=await Promise.all([
  connects('172.30.0.1',4301),connects('172.30.0.1',4302),connects('1.1.1.1',443),
  connects('2606:4700:4700::1111',443),resolver.resolve4('example.com').then(()=>true,()=>false),directResolver.resolve4('example.com').then(()=>true,()=>false),
 ]);
 const socketsAbsent=['/var/run/docker.sock','/var/run/dstack.sock'].every(p=>!fs.existsSync(p));
 const ipv6Disabled=fs.readFileSync('/proc/sys/net/ipv6/conf/all/disable_ipv6','utf8').trim()==='1';
 const result={relay,hostDenied:!hostPort,publicDenied:!publicTcp,dnsDenied:!dnsAnswer&&!directDnsAnswer,ipv6Denied:!ipv6&&ipv6Disabled,socketsAbsent};
 process.stdout.write(JSON.stringify(result));if(!Object.values(result).every(v=>v===true))process.exitCode=1;
})().catch(()=>{process.exitCode=1;});
`;

interface Canary { close(): Promise<void> }
async function startCanaries(): Promise<Canary> {
  const servers: Server[] = [], sockets = new Set<Socket>();
  const close = async () => {
    for (const socket of sockets) socket.destroy();
    await Promise.all(servers.map(server => server.listening ? new Promise<void>(resolve => server.close(() => resolve())) : undefined));
  };
  try {
    // These are reachable listeners, so a failed forbidden connection cannot be
    // mistaken for a missing service. Both disappear before real relay startup.
    for (const port of [4301, 4302]) {
      const server = createServer(socket => { sockets.add(socket); socket.once('close', () => sockets.delete(socket)); socket.end(); });
      servers.push(server);
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, '172.30.0.1', () => { server.removeListener('error', reject); resolve(); });
      });
    }
    return { close };
  } catch(error) { await close(); throw error; }
}

/** Dedicated guest only. A failed or unconfirmed cleanup prevents readiness. */
export async function verifyGuestNetworkBoundary(image: string, dependencies: { command?: CommandRunner; canaries?: () => Promise<Canary> } = {}): Promise<void> {
  invariant(/^[A-Za-z0-9./:_-]+@sha256:[a-f0-9]{64}$/.test(image), 'RUNTIME_IMAGE', 'A published pinned image is required for network verification.');
  const command = dependencies.command ?? runBoundedCommand;
  const docker = (args: string[], timeout = 15_000) => command('docker', ['--host=unix:///var/run/docker.sock', ...args], timeout);
  const name = 'tee-network-probe-' + randomUUID();
  const canaries = await (dependencies.canaries ?? startCanaries)();
  let submitted = false;
  try {
    submitted = true;
    const result = await docker(['run', '--name', name, '--label', 'io.tee-agents.probe=network-v1', '--pull', 'never', '--read-only', '--init', '--user', '1000:1000', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges', '--pids-limit', '64', '--memory', '128m', '--cpus', '1', '--network', 'tee-runtime', '--dns', '127.0.0.1', '--dns-option', 'attempts:1', '--dns-option', 'timeout:1', '--sysctl', 'net.ipv6.conf.all.disable_ipv6=1', '--sysctl', 'net.ipv6.conf.default.disable_ipv6=1', '--entrypoint', 'node', image, '-e', NETWORK_PROBE]);
    invariant(result.code === 0 && result.stdout.length < 1024, 'GUEST_NETWORK', 'Guest network denial probes failed.');
    const evidence = JSON.parse(result.stdout) as Record<string, unknown>;
    const fields = ['relay', 'hostDenied', 'publicDenied', 'dnsDenied', 'ipv6Denied', 'socketsAbsent'];
    invariant(evidence && Object.keys(evidence).length === fields.length && fields.every(field => evidence[field] === true), 'GUEST_NETWORK', 'Guest network denial probes did not provide complete evidence.');
  } finally {
    try {
      if (submitted) {
        // Only this fresh, never-assigned synthetic probe is removed.
        const removed = await docker(['rm', '--force', name]);
        invariant(removed.code === 0, 'GUEST_NETWORK_CLEANUP', 'Network probe cleanup is unconfirmed; worker must remain unavailable.');
      }
    } finally { await canaries.close(); }
  }
}
