import { invariant } from '../core/errors.ts';
import path from 'node:path';

export interface TrustedRuntimePolicy {
  gatewayURL: string;
  approvedGatewayOrigin: string;
  model: string;
  contextTokens: number;
  outputTokens: number;
  /** Worker-scoped gateway capability only. Never the NEAR/provider account credential. */
  gatewayCapability: string;
  /** Canonical paths from the pinned package, mounted read-only at /agent. */
  instructionFiles?: string[];
  localTools?: ('shell' | 'files')[];
  /** Only the platform assignment gateway may be connected; never the upstream Market credential. */
  market?: { url: string; approvedOrigin: string; capability: string };
  /** Platform-built wrapper in the pinned runtime image; no npx, install hooks or workspace executable. */
  browser?: { command: string[] };
}

/** Generated from operator-approved pins; no builder/customer configuration is merged here. */
export function trustedOpenCodeConfig(policy: TrustedRuntimePolicy): object {
  const url = new URL(policy.gatewayURL);
  invariant(url.origin === policy.approvedGatewayOrigin && ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password && !url.search && !url.hash && url.pathname === '/v1', 'RUNTIME_GATEWAY', 'Runtime gateway URL is not approved.');
  invariant(/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,255}$/.test(policy.model), 'RUNTIME_MODEL', 'Invalid approved model.');
  invariant(Number.isSafeInteger(policy.contextTokens) && policy.contextTokens > 0 && Number.isSafeInteger(policy.outputTokens) && policy.outputTokens > 0 && policy.outputTokens <= policy.contextTokens, 'RUNTIME_LIMIT', 'Invalid model limits.');
  invariant(policy.gatewayCapability.length >= 16 && policy.gatewayCapability.length <= 4096, 'RUNTIME_GATEWAY', 'Missing scoped gateway capability.');
  const instructions = policy.instructionFiles ?? [];
  invariant(instructions.length <= 16 && instructions.every(file => file.startsWith('/agent/') && path.posix.normalize(file) === file && file.length <= 512 && !/[\\\x00-\x1f]/.test(file)), 'RUNTIME_INSTRUCTIONS', 'Instructions must come from the pinned read-only agent package.');
  const servers: Record<string, object> = {};
  const policies = [
    { action: 'provider.use', resource: '*', effect: 'deny' },
    { action: 'provider.use', resource: 'verified-near', effect: 'allow' },
    { action: 'mcp.use', resource: '*', effect: 'deny' },
    { action: 'plugin.use', resource: '*', effect: 'deny' },
    { action: 'skill.use', resource: '*', effect: 'deny' },
    ...['webfetch', 'websearch', 'question', 'subagent'].map(action => ({ action: 'tool.use', resource: `${action}:*`, effect: 'deny' })),
  ];
  const localTools = policy.localTools ?? ['shell', 'files'];
  invariant(localTools.every(tool => tool === 'shell' || tool === 'files'), 'RUNTIME_TOOLS', 'Unsupported local tool capability.');
  const localActions = [...(localTools.includes('files') ? ['read', 'edit', 'glob', 'grep'] : []), ...(localTools.includes('shell') ? ['shell', 'execute'] : [])];
  const permissions = [
    { action: '*', resource: '*', effect: 'deny' },
    ...localActions.map(action => ({ action, resource: '*', effect: 'allow' })),
    { action: 'external_directory', resource: '/agent/*', effect: 'allow' },
    { action: 'external_directory', resource: '/tmp/*', effect: 'allow' },
  ];
  if (policy.market) {
    const market = new URL(policy.market.url);
    invariant(market.origin === policy.market.approvedOrigin && ['http:', 'https:'].includes(market.protocol) && !market.username && !market.password && !market.search && !market.hash && market.pathname === '/mcp', 'RUNTIME_MCP', 'Market MCP must use the approved assignment gateway.');
    invariant(policy.market.capability.length >= 16 && policy.market.capability.length <= 4096 && !/[\r\n\0]/.test(policy.market.capability), 'RUNTIME_MCP', 'Invalid assignment gateway capability.');
    servers.market = { type: 'remote', url: market.href, headers: { Authorization: `Bearer ${policy.market.capability}` }, oauth: false, timeout: { startup: 10_000, catalog: 10_000, execution: 60_000 } };
    policies.push({ action: 'mcp.use', resource: 'market', effect: 'allow' });
    permissions.push({ action: 'market_*', resource: '*', effect: 'allow' });
  }
  if (policy.browser) {
    invariant(policy.browser.command.length >= 1 && policy.browser.command.length <= 32 && policy.browser.command[0] === '/opt/tee-agents/bin/browser-mcp' && policy.browser.command.every(value => value.length <= 1024 && !/[\r\n\0]/.test(value)), 'RUNTIME_MCP', 'Browser must use the pinned platform wrapper.');
    servers.browser = { type: 'local', command: [...policy.browser.command], cwd: '/workspace', timeout: { startup: 30_000, catalog: 10_000, execution: 60_000 } };
    policies.push({ action: 'mcp.use', resource: 'browser', effect: 'allow' });
    permissions.push({ action: 'browser_*', resource: '*', effect: 'allow' });
  }
  return {
    model: 'verified-near/approved', update: 'disable', share: 'disabled', automations: false,
    warming: false, snapshots: true, lsp: false, formatter: false, websearch: false,
    compaction: { auto: false, background: false },
    plugins: [], skills: [], instructions: [...instructions], mcp: { servers }, permissions,
    providers: { 'verified-near': {
      package: '@opencode/ai/providers/openai-compatible',
      settings: { baseURL: url.href.replace(/\/$/, ''), apiKey: policy.gatewayCapability },
      models: { approved: {
        modelID: policy.model, capabilities: { tools: true, input: ['text'], output: ['text'] },
        limit: { context: policy.contextTokens, output: policy.outputTokens },
      } },
    } },
    policies,
  };
}

/** Immutable environment for the supervised container. Trusted config is mounted at /etc/opencode. */
export function runtimeEnvironment(password: string): Record<string, string> {
  invariant(password.length >= 24 && password.length <= 4096 && !/[\r\n\0]/.test(password), 'RUNTIME_AUTH', 'Invalid runtime credential.');
  return {
    PATH: '/usr/local/bin:/usr/bin:/bin', LANG: 'C.UTF-8', SHELL: '/bin/sh',
    XDG_DATA_HOME: '/state/data', XDG_CACHE_HOME: '/state/cache', XDG_CONFIG_HOME: '/tmp/config', XDG_STATE_HOME: '/tmp/state',
    OPENCODE_TEST_HOME: '/tmp/home', TMPDIR: '/tmp', OPENCODE_PASSWORD: password,
    OPENCODE_CONFIG_PROJECT_DISABLE: 'true', OPENCODE_DISABLE_CLAUDE_CODE: 'true',
    OPENCODE_DISABLE_CLAUDE_CODE_SKILLS: 'true', OPENCODE_DISABLE_CLAUDE_CODE_PROMPT: 'true',
    OPENCODE_DISABLE_CLAUDE_CODE_COMMANDS: 'true', OPENCODE_DISABLE_EXTERNAL_SKILLS: 'true',
    OPENCODE_DISABLE_MODELS_FETCH: '1', OPENCODE_DISABLE_FREE_MODELS: '1', OPENCODE_DISABLE_AUTOUPDATE: 'true',
  };
}
