import { X509Certificate } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { TLSSocket } from 'node:tls';
import { DstackClient } from '@phala/dstack-sdk';
import { channelReportData, hex } from './attestation.ts';

export interface EvidenceAttester { attest(data: Buffer): Promise<{ attestation: Uint8Array }> }
/** Mount the public leaf certificate, not the ingress private key, into this process. */
export function createEvidenceHandler(options: {
  certificatePath: string;
  dstackEndpoint?: string;
  timeoutMs?: number;
  maxConcurrent?: number;
  maxQueued?: number;
  queueTimeoutMs?: number;
}, attester: EvidenceAttester = new DstackClient(options.dstackEndpoint, { timeoutMs: options.timeoutMs ?? 10_000 })) {
  if (options.dstackEndpoint !== undefined && (!options.dstackEndpoint.startsWith('/') || options.dstackEndpoint.includes('\0'))) throw new Error('Production attestation requires the local dstack Unix socket');
  if (!Number.isSafeInteger(options.maxConcurrent ?? 4) || (options.maxConcurrent ?? 4) < 1) throw new Error('maxConcurrent must be positive');
  const maximum = options.maxConcurrent ?? 4, maxQueued = options.maxQueued ?? 0, queueTimeoutMs = options.queueTimeoutMs ?? 1000;
  if (!Number.isSafeInteger(maxQueued) || maxQueued < 0 || maxQueued > 256) throw new Error('maxQueued must be between zero and 256');
  if (!Number.isSafeInteger(queueTimeoutMs) || queueTimeoutMs < 1 || queueTimeoutMs > 10000) throw new Error('queueTimeoutMs must be between one and 10000');
  let inFlight = 0;
  const waiting: { admit(): void }[] = [];
  const slot = () => {
    inFlight++;
    let held = true;
    return () => {
      if (!held) return; held = false; inFlight--;
      while (inFlight < maximum && waiting.length) waiting[0]!.admit();
    };
  };
  const acquire = (request: IncomingMessage, response: ServerResponse): Promise<(() => void) | undefined> => {
    if (inFlight < maximum) return Promise.resolve(slot());
    if (waiting.length >= maxQueued) { response.writeHead(429).end('{"error":"busy"}'); return Promise.resolve(undefined); }
    return new Promise(resolve => {
      const deadline = performance.now() + queueTimeoutMs;
      let settled = false;
      const finish = (admitted: boolean) => {
        if (settled) return; settled = true;
        const index = waiting.indexOf(waiter); if (index >= 0) waiting.splice(index, 1);
        clearTimeout(timer); request.removeListener('aborted', cancelled); response.removeListener('close', cancelled);
        if (!admitted || request.aborted || response.destroyed || performance.now() >= deadline) {
          if (!response.destroyed && !response.writableEnded) response.writeHead(503).end('{"error":"attestation_unavailable"}');
          resolve(undefined); return;
        }
        resolve(slot());
      };
      const cancelled = () => finish(false), waiter = { admit: () => finish(true) };
      const timer = setTimeout(cancelled, queueTimeoutMs);
      waiting.push(waiter); request.once('aborted', cancelled); response.once('close', cancelled);
      if (request.aborted || response.destroyed) cancelled();
    });
  };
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
    const release = await acquire(request, response);
    if (!release) return true;
    try {
      if (request.aborted || response.destroyed) return true;
      // Bind the certificate actually negotiated on this connection, including
      // keep-alive connections established before a control certificate rotation.
      // Plain HTTP is retained only for isolated handler fixtures.
      const cert = request.socket instanceof TLSSocket
        ? request.socket.getX509Certificate()
        : new X509Certificate(await readFile(options.certificatePath));
      if (!cert) throw new Error('TLS certificate unavailable');
      const spki = cert.publicKey.export({ format: 'der', type: 'spki' });
      const result = await attester.attest(channelReportData(nonce, spki));
      if (!response.destroyed) response.writeHead(200).end(JSON.stringify({ attestation: Buffer.from(result.attestation).toString('hex') }));
    } catch { if (!response.destroyed) response.writeHead(503).end('{"error":"attestation_unavailable"}'); }
    finally { release(); }
    return true;
  };
}
