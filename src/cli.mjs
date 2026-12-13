import { readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { SignatureV4 } from '@smithy/signature-v4';
import { Hash } from '@smithy/hash-node';
import { fromIni } from '@aws-sdk/credential-providers';
import { createAdapter } from './adapter.mjs';
import { bedrockSolSpeedCheck } from './sol-speed.mjs';

const path = process.argv[process.argv.indexOf('--config') + 1];
if (!process.argv.includes('--config') || !path) throw new Error('Usage: node src/cli.mjs --config /absolute/config.json');
const config = JSON.parse(readFileSync(path, 'utf8'));
const region = config.region ?? 'us-east-1';
if (!/^[a-z]{2}(?:-[a-z]+)+-\d$/.test(region)) throw new Error('Invalid AWS region');
const credentials = fromIni({ profile: config.profile ?? 'default' });
const signer = new SignatureV4({ credentials, region, service: 'bedrock', sha256: Hash.bind(null, 'sha256') });
const upstreamBaseUrl = `https://bedrock-runtime.${region}.amazonaws.com/openai/v1`;
const token = readFileSync(config.token_file, 'utf8').trim();
const log = event => console.log(JSON.stringify({ time: new Date().toISOString(), ...event }));
const adapter = createAdapter({
  token, upstreamBaseUrl, defaultServiceTier: config.default_service_tier ?? 'default',
  readModelCatalog: () => readFile(join(dirname(path), 'models.json')),
  validateServiceTier: bedrockSolSpeedCheck(dirname(path), config),
  modelAliases: {
    'gpt-6.1-sol': 'global.openai.gpt-6.1-sol',
    'gpt-6.2-sol': 'global.openai.gpt-6.2-sol',
    'gpt-6.2-astra': 'global.openai.gpt-6.2-astra',
    ...config.model_aliases,
  }, log,
  sign: async (url, method, body, extra) => (await signer.sign({
    protocol: url.protocol, hostname: url.hostname, port: url.port || undefined,
    path: url.pathname, method, headers: { host: url.host, ...extra }, body,
  })).headers,
});
const port = await adapter.listen(config.port ?? 8788);
log({ event: 'listening', host: '127.0.0.1', port, upstream: upstreamBaseUrl });
for (const signal of ['SIGTERM', 'SIGINT']) process.once(signal, async () => {
  log({ event: 'stopping' });
  await adapter.close();
  process.exit(0);
});
