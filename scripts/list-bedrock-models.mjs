// Read active inference-profile IDs using the adapter's AWS credentials.
// Only profile metadata is returned; credentials and signed headers stay private.
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { SignatureV4 } from '@smithy/signature-v4';
import { Hash } from '@smithy/hash-node';
import { fromIni } from '@aws-sdk/credential-providers';

const path = process.argv.includes('--config')
  ? process.argv[process.argv.indexOf('--config') + 1]
  : join(homedir(), '.config/bedrock-codex-adapter/config.json');
const config = JSON.parse(readFileSync(path, 'utf8'));
const region = config.region ?? 'us-east-1';
if (!/^[a-z]{2}(?:-[a-z]+)+-\d$/.test(region)) throw new Error('Invalid AWS region');
const signer = new SignatureV4({
  credentials: fromIni({ profile: config.profile ?? 'default' }),
  region, service: 'bedrock', sha256: Hash.bind(null, 'sha256'),
});
const profiles = [];
let nextToken;
do {
  const url = new URL(`https://bedrock.${region}.amazonaws.com/inference-profiles`);
  url.searchParams.set('maxResults', '1000');
  if (nextToken) url.searchParams.set('nextToken', nextToken);
  const signed = await signer.sign({
    protocol: url.protocol, hostname: url.hostname, path: url.pathname,
    query: Object.fromEntries(url.searchParams), method: 'GET', headers: { host: url.host },
  });
  const response = await fetch(url, { headers: signed.headers, signal: AbortSignal.timeout(20000) });
  if (!response.ok) throw new Error(`Bedrock profile discovery failed (${response.status}): ${(await response.text()).slice(0, 500)}`);
  const result = await response.json();
  profiles.push(...(result.inferenceProfileSummaries ?? []).filter(profile =>
    profile.status === 'ACTIVE' && /^(global|us)\.openai\./.test(profile.inferenceProfileId)));
  nextToken = result.nextToken;
} while (nextToken);
console.log(JSON.stringify(profiles.map(profile => ({
  model: profile.inferenceProfileId,
  description: profile.description,
})), null, 2));
