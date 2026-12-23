import type { IncomingMessage, ServerResponse } from 'node:http';
import type { OperationGuard } from '../core/contracts.ts';
import { InferenceError, checkSignal, requireInference, sanitizeInferenceError } from './errors.ts';
import { VerifiedChatGateway } from './gateway.ts';

export type InferenceAuthorizer = (request: IncomingMessage) => Promise<OperationGuard>;

/** Local capability authorization is supplied by the supervisor, never by body fields. */
export function createInferenceHandler(gateway: VerifiedChatGateway, authorize: InferenceAuthorizer) {
  return async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    const disconnected = new AbortController();
    const abort = () => disconnected.abort(new InferenceError('INFERENCE_CANCELLED'));
    const close = () => { if (!response.writableEnded) abort(); };
    request.once('aborted', abort);
    response.once('close', close);
    const timer = setTimeout(() => {
      disconnected.abort(new InferenceError('INFERENCE_DEADLINE'));
      request.destroy();
    }, gateway.requestTimeoutMs);
    try {
      requireInference(request.method === 'POST' && request.url === '/v1/chat/completions', 'INFERENCE_REQUEST');
      requireInference(request.headers['content-type']?.split(';')[0]?.trim().toLowerCase() === 'application/json', 'INFERENCE_REQUEST');
      requireInference(request.headers['content-encoding'] === undefined, 'INFERENCE_REQUEST');
      for (const header of Object.keys(request.headers)) {
        requireInference(!/^(x-model-|x-signing-|x-e2ee|x-nearai|x-api-key$|api-key$)/.test(header), 'INFERENCE_REQUEST');
      }
      let guard: OperationGuard;
      try { guard = await authorize(request); } catch { throw new InferenceError('INFERENCE_CANCELLED'); }
      const signal = AbortSignal.any([guard.signal, disconnected.signal]);
      checkSignal(signal);
      const declared = request.headers['content-length'];
      if (declared !== undefined) requireInference(/^\d+$/.test(declared) && Number(declared) <= gateway.requestByteLimit, 'INFERENCE_LIMIT');
      const chunks: Buffer[] = [];
      let length = 0;
      for await (const chunk of request) {
        checkSignal(signal);
        const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        length += bytes.length;
        requireInference(length <= gateway.requestByteLimit, 'INFERENCE_LIMIT');
        chunks.push(bytes);
      }
      let body: unknown;
      try { body = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks))); } catch { throw new InferenceError('INFERENCE_REQUEST'); }
      await gateway.request({
        body, guard: { signal, assertActive: () => guard.assertActive() },
        release: output => {
          checkSignal(signal);
          requireInference(!response.destroyed && !response.headersSent, 'INFERENCE_CANCELLED');
          response.writeHead(200, { 'content-type': output.contentType, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
          response.end(Buffer.from(output.body));
        },
      });
    } catch (error) {
      const safe = sanitizeInferenceError(error);
      if (!response.destroyed && !response.headersSent) {
        response.writeHead(safe.status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
        response.end(JSON.stringify({ error: { code: safe.code, message: safe.message } }));
      } else if (!response.writableEnded) response.destroy();
    } finally {
      clearTimeout(timer);
      request.removeListener('aborted', abort);
      response.removeListener('close', close);
    }
  };
}
