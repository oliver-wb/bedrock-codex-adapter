// Compare minimal requests directly against Bedrock, independent of the bridge.
import { readFileSync, writeFileSync, mkdirSync, renameSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { SignatureV4 } from '@smithy/signature-v4';
import { Hash } from '@smithy/hash-node';
import { fromIni } from '@aws-sdk/credential-providers';
const config = JSON.parse(readFileSync(join(homedir(), '.config/bedrock-codex-adapter/config.json'), 'utf8'));
const {values, positionals} = parseArgs({ options: {region: {type: 'string'}, tiers: {type: 'string'},
  'record-tiers': {type: 'boolean'}, 'all': {type: 'boolean'}}, allowPositionals: true });
const region = values.region ?? config.region;
const tiers = (values.tiers ?? 'ultrafast,default').split(',');
if (!/^[a-z]{2}(?:-[a-z]+)+-\d$/.test(region) || tiers.some(tier => !['default', 'priority', 'ultrafast'].includes(tier))) throw new Error('Invalid region or tiers');
if (values['record-tiers'] && (region !== config.region || !tiers.includes('default'))) {
  throw new Error('Record tiers for the configured AWS region and include default as a control.');
}
const signer = new SignatureV4({ credentials: fromIni({profile: config.profile}), region, service: 'bedrock', sha256: Hash.bind(null, 'sha256') });
if (values.all && positionals.length) throw new Error('Use --all or explicit model IDs.');
const models = values.all
  ? JSON.parse(readFileSync(join(homedir(), '.config/bedrock-codex-adapter/models.json'), 'utf8')).models.map(m => m.slug)
  : positionals;
if (!models.length) throw new Error('Choose a Bedrock model ID or --all. These requests incur AWS charges.');
const results = [];
for (const model of models) {
  results.push(...await Promise.all(tiers.map(async tier => {
    const started = performance.now();
    const url = new URL(`https://bedrock-runtime.${region}.amazonaws.com/openai/v1/responses`);
    const body = JSON.stringify({ model, service_tier: tier, input: 'Reply with exactly OK.', reasoning: {effort: 'low'}, max_output_tokens: 128, store: false });
    const headers = (await signer.sign({ protocol: url.protocol, hostname: url.hostname, path: url.pathname, method: 'POST', headers: {host: url.host, 'content-type': 'application/json'}, body })).headers;
    let result;
    try {
      const response = await fetch(url, {method: 'POST', headers, body, signal: AbortSignal.timeout(30000)});
      const raw = await response.text();
      let data; try {data = JSON.parse(raw)} catch {data = {raw: raw.slice(0, 500)}}
      result = { model, requested_tier: tier, status: response.status, request_id: response.headers.get('x-amzn-requestid'), response_id: data.id, resolved_tier: data.service_tier, completed: data.status === 'completed',
        correct: data.output?.flatMap(item => item.content ?? []).map(part => part.text ?? '').join('').trim() === 'OK', usage: data.usage, error: data.error ?? (response.ok ? undefined : data), elapsed_ms: Math.round(performance.now()-started) };
    } catch(error) { result = {model, requested_tier: tier, error: error.message, elapsed_ms: Math.round(performance.now()-started)}; }
    console.log(model, tier, result.status ?? 'network error', result.resolved_tier ?? result.error?.code ?? 'unknown',
      result.completed && result.correct && result.resolved_tier === tier ? 'verified' : 'unverified');
    return result;
  })));
}
mkdirSync('test-results', {recursive: true});
writeFileSync(`test-results/model-probes-${region}-${tiers.join('-')}.json`, JSON.stringify({at:new Date().toISOString(), region, results}, null, 2)+'\n');

if (values['record-tiers']) {
  const file = join(homedir(), '.config/bedrock-codex-adapter/combined-tier-results.json');
  const profile = config.profile ?? 'default';
  let report = {};
  try {
    const previous = JSON.parse(readFileSync(file, 'utf8'));
    if (previous.region === region && previous.profile === profile) report = previous;
  } catch (error) { if (error.code !== 'ENOENT') throw error; }
  const unavailable = report.unavailable ?? {};
  for (const model of models) {
    const rows = results.filter(row => row.model === model);
    if (!rows.some(row => row.requested_tier === 'default' && row.status === 200 && row.completed && row.correct && row.resolved_tier === 'default')) continue;
    const failed = new Set(unavailable[model] ?? []);
    for (const row of rows.filter(row => row.requested_tier !== 'default')) {
      if (row.status === 200 && row.completed && row.correct && row.resolved_tier === row.requested_tier) failed.delete(row.requested_tier);
      const unsupportedTier = row.status === 400 && row.error?.code === 'validation_error'
        && row.error.message === `'${row.requested_tier}' is not supported for 'service_tier' on this model`;
      if (unsupportedTier || (row.status === 500 && row.error?.code === 'internal_server_error')) {
        failed.add(row.requested_tier);
      }
    }
    if (failed.size) unavailable[model] = [...failed].sort();
    else delete unavailable[model];
  }
  const pending = file + '.' + process.pid + '.tmp';
  writeFileSync(pending, JSON.stringify({...report, region, profile, checked_at: new Date().toISOString(), unavailable}, null, 2) + '\n', {mode: 0o600});
  renameSync(pending, file);
}
