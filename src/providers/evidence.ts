import { X509Certificate } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { DstackClient } from '@phala/dstack-sdk';
import { channelReportData, hex } from './attestation.ts';

export interface EvidenceAttester { attest(data: Buffer): Promise<{ attestation: Uint8Array }> }
/** Mount the public leaf certificate, not the ingress private key, into this process. */
export function createEvidenceHandler(options: {
  certificatePath: string;
  dstackEndpoint?: string;
  timeoutMs?: number;
  maxConcurrent?: number;
}, attester: EvidenceAttester = new DstackClient(options.dstackEndpoint, { timeoutMs: options.timeoutMs ?? 10_000 })) {
  if (options.dstackEndpoint !== undefined && (!options.dstackEndpoint.startsWith('/') || options.dstackEndpoint.includes('\0'))) throw new Error('Production attestation requires the local dstack Unix socket');
  if (!Number.isSafeInteger(options.maxConcurrent ?? 4) || (options.maxConcurrent ?? 4) < 1) throw new Error('maxConcurrent must be positive');
  let inFlight = 0;
  return async (request: IncomingMessage, response: ServerResponse): Promise<boolean> => {
    let url: URL;
    try { url = new URL(request.url ?? '/', 'http://worker.invalid'); }
    catch { response.writeHead(400).end('{"error":"invalid_request"}'); return true; }
    if (url.pathname !== '/v1/attestation') return false;
    response.setHeader('content-type', 'application/json');
    response.setHeader('cache-control', 'no-store');
    if (request.method !== 'GET' || url.searchParams.size !== 1 || !url.searchParams.has('nonce') || request.headers['content-length'] || request.headers['transfer-encoding']) {
      response.writeHead(400).end('{"error":"invalid_challenge"}'); return true;
    }
    let nonce: Buffer;
    try { nonce = Buffer.from(hex(url.searchParams.get('nonce'), 32), 'hex'); }
    catch { response.writeHead(400).end('{"error":"invalid_challenge"}'); return true; }
    if (inFlight >= (options.maxConcurrent ?? 4)) { response.writeHead(429).end('{"error":"busy"}'); return true; }
    inFlight++;
    try {
      // Reload the public certificate on each challenge so certificate rotation fails closed.
      const cert = new X509Certificate(await readFile(options.certificatePath));
      const spki = cert.publicKey.export({ format: 'der', type: 'spki' });
      const result = await attester.attest(channelReportData(nonce, spki));
      response.writeHead(200).end(JSON.stringify({ attestation: Buffer.from(result.attestation).toString('hex') }));
    } catch { response.writeHead(503).end('{"error":"attestation_unavailable"}'); }
    finally { inFlight--; }
    return true;
  };
}
