import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createCombinedGateway } from './combined.mjs';
import { bedrockSolSpeedCheck } from './sol-speed.mjs';

const state = join(homedir(), '.config/bedrock-codex-adapter');
const config = JSON.parse(readFileSync(join(state, 'config.json'), 'utf8'));
const gateway = createCombinedGateway({
  token: readFileSync(config.token_file, 'utf8').trim(),
  bedrockBase: 'http://127.0.0.1:' + config.port + '/v1',
  catalog: JSON.parse(readFileSync(join(state, 'combined-models.json'), 'utf8')),
  validateServiceTier: bedrockSolSpeedCheck(state, config),
  log: event => console.log(JSON.stringify({ time: new Date().toISOString(), ...event })),
});
await gateway.listen(8789);
for (const signal of ['SIGTERM', 'SIGINT']) process.once(signal, () => gateway.close());
