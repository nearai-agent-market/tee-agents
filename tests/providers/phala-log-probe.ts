import { createRequire } from 'node:module';

// Subprocess fixture: all values below are synthetic. Captured streams must
// never be forwarded by the parent test, including when a regression occurs.
const marker = 'SYNTHETIC_PRIVATE_PHALA_';
const apiKey = marker + 'CREDENTIAL';
const requestBody = marker + 'REQUEST_BODY';
const responseBody = marker + 'RESPONSE_BODY';
const workerId = '550e8400e29b41d4a716446655440000';
const mode = process.argv[2];
let stage = 'imports';

async function probe() {
  const { createPhalaClient, PHALA_API_ORIGIN, PHALA_API_VERSION } = await import('../../src/providers/phala-client.ts');
  const { createPhalaApi } = await import('../../src/providers/phala.ts');
  const { createPhalaDiscoveryApi } = await import('../../src/providers/discovery.ts');
  const { createClient } = await import('@phala/cloud');
  // Resolve the SDK's own debug dependency; the test must exercise that exact
  // instance even if a future installation contains more than one copy.
  const debug = createRequire(import.meta.resolve('@phala/cloud'))('debug') as { enable(namespaces: string): void };
  const signal = AbortSignal.timeout(10_000);
  const config = { apiKey, workspace: 'synthetic-workspace', timeout: 1_000, signal };
  const client = mode === 'unsafe-control'
    ? createClient({ ...config, baseURL: PHALA_API_ORIGIN, version: PHALA_API_VERSION, retry: 0 })
    : createPhalaClient(config);
  const lifecycle = createPhalaApi({ apiKey, workspace: config.workspace });
  const discovery = createPhalaDiscoveryApi({ apiKey, workspace: config.workspace });
  if (mode === 'after-import') debug.enable('phala::*');
  let calls = 0;
  globalThis.fetch = async (input, init) => {
    calls++;
    const url = new URL(input instanceof Request ? input.url : String(input));
    const headers = new Headers(init?.headers);
    if (url.origin !== new URL(PHALA_API_ORIGIN).origin || headers.get('X-API-Key') !== apiKey ||
      headers.get('X-Phala-Version') !== PHALA_API_VERSION || headers.get('X-Phala-Workspace') !== config.workspace ||
      init?.redirect !== 'manual' || !init.signal) throw new Error('request contract changed');
    // Enable logging only after the request hook has run: responses and error
    // responses must remain silent despite a configuration change in flight.
    if (mode === 'during-response' || mode === 'during-error') debug.enable('phala::api-client');
    const responseHeaders = { 'x-private-fixture': responseBody };
    if (url.pathname.endsWith('/form')) {
      if (!(init.body instanceof FormData) || headers.has('content-type')) throw new Error('multipart contract changed');
      return Response.json({ value: responseBody }, { headers: responseHeaders });
    }
    if (url.pathname.endsWith('/body')) {
      if (init?.method !== 'POST' || typeof init.body !== 'string' || !init.body.includes(requestBody)) throw new Error('body contract changed');
      return Response.json({ value: responseBody }, { headers: responseHeaders });
    }
    if (url.pathname.endsWith('/paginated')) return Response.json({ page: 1, page_size: 5, pages: 0, total: 0, items: [], private_fixture: responseBody }, { headers: responseHeaders });
    if (url.pathname.endsWith('/redirect')) return Response.json({ detail: responseBody }, { status: 302, headers: { ...responseHeaders, location: 'https://other.invalid' } });
    return Response.json({ detail: responseBody }, { status: url.pathname.endsWith('/error') ? 503 : 404, headers: responseHeaders });
  };

  stage = 'request-and-response';
  const response = await client.post<{ value: string }>('/body', { private: requestBody });
  if (response.value !== responseBody) throw new Error('response contract changed');
  if (mode === 'unsafe-control') { process.stdout.write('OK\n'); return; }
  stage = 'multipart';
  const form = new FormData(); form.set('private', requestBody);
  await client.post('/form', form);
  stage = 'lifecycle-not-found';
  if (await lifecycle.findById(workerId, signal) !== null) throw new Error('not-found contract changed');
  stage = 'discovery-success';
  await discovery.listPage(1, 5, signal);
  stage = 'discovery-not-found';
  if (await discovery.info(workerId, signal) !== null) throw new Error('discovery contract changed');
  stage = 'error-response';
  if (mode === 'during-error') debug.enable('');
  let rejected = false;
  try { await client.get('/error'); } catch (error) { rejected = typeof error === 'object' && error !== null && 'status' in error && error.status === 503; }
  if (!rejected) throw new Error('error contract changed');
  stage = 'redirect'; rejected = false;
  try { await client.get('/redirect'); } catch { rejected = true; }
  if (!rejected || calls !== 7) throw new Error('redirect or retry contract changed');
  process.stdout.write('OK\n');
}

try { await probe(); }
catch { process.stderr.write('probe failed at ' + stage + '\n'); process.exitCode = 1; }
