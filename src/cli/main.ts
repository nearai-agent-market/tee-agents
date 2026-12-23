#!/usr/bin/env node
import { readFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { collectSource } from '../build/bundle.ts';
import { connectVerifiedDestination, type VerifiedRequest } from '../providers/channel.ts';
import type { AttestationPolicy } from '../providers/attestation.ts';
import { invariant, publicError } from '../core/errors.ts';
import { identifier } from '../core/validate.ts';

const help = `tee-agents — confidential agent deployment and durable threads

Usage:
  tee-agents inspect [source-directory]
  tee-agents deploy [source-directory]
  tee-agents thread create <deployment-id> --request-id <id>
  tee-agents thread lookup <request-id>
  tee-agents thread get|messages|artifacts|resume|suspend|delete <thread-id>
  tee-agents message <thread-id> --text-file <file> --request-id <id>

Options:
  --endpoint <https-origin>   Control/build service origin
  --policy <file>             Reviewed Phala release policy JSON
  --verifier <origin>         Trusted local dstack-verifier service
  --local                    Explicit non-TEE localhost development mode
  --cursor <message-id>       Continue a thread messages page
  --limit <1..100>            Maximum messages per page
  --help                     Show this help

Read tenant credentials from TEE_AGENTS_TOKEN. Never put credentials in source,
arguments or agent.yaml. Production transport verifies attestation and the actual
TLS key before sending credentials or source. inspect uses no network.
`;

async function main(): Promise<void> {
  const parsed = parseArgs({ allowPositionals: true, options: {
    endpoint: { type: 'string' }, policy: { type: 'string' }, verifier: { type: 'string' },
    local: { type: 'boolean', default: false }, help: { type: 'boolean', default: false },
    'text-file': { type: 'string' }, 'request-id': { type: 'string' },
    cursor: { type: 'string' }, limit: { type: 'string' },
  } });
  const [command, subcommand, target] = parsed.positionals;
  if (parsed.values.help || !command) { process.stdout.write(help); return; }
  if (command === 'inspect') {
    const source = await collectSource(subcommand ?? '.');
    process.stdout.write(JSON.stringify({ sourceDigest: source.digest, files: source.bundle.files.map(f => f.path), bytes: source.bytes, manifest: source.manifest }, null, 2) + '\n'); return;
  }
  let method: VerifiedRequest['method']; let path: string; let body: unknown;
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (command === 'deploy') { method = 'POST'; path = '/v1/deployments'; body = (await collectSource(subcommand ?? '.')).bundle; }
  else if (command === 'thread' && subcommand === 'create') {
    invariant(parsed.values['request-id'], 'CLI_ARGUMENT', '--request-id is required for durable thread creation.');
    method = 'POST'; path = '/v1/threads'; body = { deploymentId: identifier(target ?? '') }; headers['idempotency-key'] = identifier(parsed.values['request-id']);
  }
  else if (command === 'thread' && subcommand === 'lookup') { method = 'GET'; path = `/v1/thread-requests/${identifier(target ?? '')}`; }
  else if (command === 'thread' && ['get', 'messages', 'artifacts', 'resume', 'suspend', 'delete'].includes(subcommand ?? '')) {
    path = `/v1/threads/${identifier(target ?? '')}`;
    method = ['get', 'messages', 'artifacts'].includes(subcommand!) ? 'GET' : subcommand === 'delete' ? 'DELETE' : 'POST';
    if (method === 'POST' || ['messages', 'artifacts'].includes(subcommand!)) path += `/${subcommand}`;
    if (subcommand === 'messages') {
      const query = new URLSearchParams();
      if (parsed.values.cursor) query.set('cursor', identifier(parsed.values.cursor));
      if (parsed.values.limit) { invariant(/^(?:[1-9][0-9]?|100)$/.test(parsed.values.limit), 'CLI_ARGUMENT', '--limit must be 1..100.'); query.set('limit', parsed.values.limit); }
      if (query.size) path += `?${query}`;
    }
  } else if (command === 'message') {
    invariant(parsed.values['text-file'] && parsed.values['request-id'], 'CLI_ARGUMENT', '--text-file and --request-id are required.');
    const text = await readFile(parsed.values['text-file'], 'utf8');
    invariant(Buffer.byteLength(text) <= 256 * 1024, 'CLI_ARGUMENT', 'Message file exceeds 256 KiB.');
    method = 'POST'; path = `/v1/threads/${identifier(subcommand ?? '')}/messages`; body = { text };
    headers['idempotency-key'] = identifier(parsed.values['request-id']);
  } else { invariant(false, 'CLI_ARGUMENT', 'Unknown command. Run with --help.'); }
  const token = process.env.TEE_AGENTS_TOKEN;
  invariant(typeof token === 'string' && token.length >= 32 && token.length <= 256, 'CLI_AUTH', 'Configure TEE_AGENTS_TOKEN securely.');
  const endpoint = parsed.values.endpoint ?? process.env.TEE_AGENTS_ENDPOINT;
  invariant(endpoint, 'CLI_ENDPOINT', '--endpoint is required.');
  headers.authorization = `Bearer ${token}`;
  const request: VerifiedRequest = { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) };
  let response: Response;
  if (parsed.values.local) {
    const url = new URL(endpoint);
    invariant(url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) && url.pathname === '/' && !url.search && !url.hash && !url.username && !url.password, 'CLI_ENDPOINT', '--local requires a bare HTTP loopback origin.');
    process.stderr.write('Local development: no TEE attestation or confidentiality claim.\n');
    response = await fetch(new URL(path, url), { method, headers, ...(request.body === undefined ? {} : { body: request.body as string }), redirect: 'error', signal: AbortSignal.timeout(30_000) });
  } else {
    invariant(parsed.values.policy && parsed.values.verifier, 'CLI_POLICY', '--policy and --verifier are required before protected transfers.');
    const policy = JSON.parse(await readFile(parsed.values.policy, 'utf8')) as AttestationPolicy;
    const destination = await connectVerifiedDestination({ origin: endpoint, policy, verifierOrigin: parsed.values.verifier });
    try { response = await destination.request(path, request); } finally { destination.close(); }
  }
  invariant(response.ok, 'API_ERROR', `Service returned HTTP ${response.status}.`, response.status);
  const reader = response.body?.getReader(); invariant(reader, 'CLI_RESPONSE', 'Service response is empty.');
  const chunks: Uint8Array[] = []; let bytes = 0;
  try {
    for (;;) {
      const part = await reader.read(); if (part.done) break;
      bytes += part.value.length; invariant(bytes <= 8 * 1024 * 1024, 'CLI_RESPONSE', 'Service response is too large.'); chunks.push(part.value);
    }
  } catch (error) { await reader.cancel().catch(() => undefined); throw error; } finally { reader.releaseLock(); }
  process.stdout.write(Buffer.concat(chunks).toString() + '\n');
}
void main().catch(error => { const safe = publicError(error); process.stderr.write(`${safe.code}: ${safe.message}\n`); process.exitCode = 1; });
