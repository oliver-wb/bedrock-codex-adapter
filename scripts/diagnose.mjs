// Isolated live bridge: never restarts the installed service or logs prompt content.
import { readFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { SignatureV4 } from '@smithy/signature-v4';
import { Hash } from '@smithy/hash-node';
import { fromIni } from '@aws-sdk/credential-providers';
import { createAdapter } from '../src/adapter.mjs';

const config = JSON.parse(readFileSync(join(homedir(), '.config/bedrock-codex-adapter/config.json'), 'utf8'));
const signer = new SignatureV4({
  credentials: fromIni({ profile: config.profile ?? 'default' }),
  region: config.region, service: 'bedrock', sha256: Hash.bind(null, 'sha256'),
});
const logs = [];
const modelArg = process.argv.includes('--model') ? process.argv[process.argv.indexOf('--model') + 1] : null;
const tierArg = process.argv.includes('--service-tier') ? process.argv[process.argv.indexOf('--service-tier') + 1] : 'ultrafast';
const label = (modelArg ? modelArg.replace(/[^a-zA-Z0-9.-]/g, '_') : (process.argv.includes('--global-model') ? 'global' : 'short')) +
  (process.argv.includes('--no-retention') ? '-no-retention' : '') +
  (process.argv.includes('--http') ? '-http' : '') + '-' + tierArg.replace(/[^a-zA-Z0-9_-]/g, '_');
const adapter = createAdapter({
  token: readFileSync(config.token_file, 'utf8').trim(),
  upstreamBaseUrl: `https://bedrock-runtime.${config.region}.amazonaws.com/openai/v1`,
  modelAliases: config.model_aliases,
  defaultServiceTier: tierArg,
  retainAdditionalTools: !process.argv.includes('--no-retention'),
  sign: async (url, method, body, extra) => (await signer.sign({
    protocol: url.protocol, hostname: url.hostname, port: url.port || undefined,
    path: url.pathname, method, headers: { host: url.host, ...extra }, body,
  })).headers,
  log: event => { logs.push(event); console.log(JSON.stringify(event)); },
});
try {
  const port = await adapter.listen();
  const child = spawn('python3', ['scripts/test-codex.py', '--multi', ...process.argv.slice(2)], {
    stdio: 'inherit', env: { ...process.env, ADAPTER_TEST_PORT: String(port), ADAPTER_TEST_LABEL: `codex-diagnostic-${label}` },
  });
  const code = await new Promise(resolve => child.once('exit', resolve));
  mkdirSync('test-results', { recursive: true });
  writeFileSync(`test-results/wire-${label}.json`, JSON.stringify({ logs, stats: adapter.stats }, null, 2) + '\n');
  process.exitCode = code ?? 1;
} finally {
  await adapter.close();
}
