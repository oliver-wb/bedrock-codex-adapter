import { readFileSync } from 'node:fs';
import { join } from 'node:path';

export class UnsupportedSolSpeed extends Error {
  constructor(tier) {
    const speed = tier === 'priority' ? 'Fast' : 'Ultrafast';
    super(`Bedrock GPT-6.2 Sol is unavailable at ${speed} on this account. Choose Standard for Sol or GPT-6.2 Astra on Bedrock for Ultrafast. High reasoning works at Standard speed.`);
    this.status = 400;
  }
}

export function bedrockSolSpeedCheck(stateDirectory, config) {
  const resultsFile = join(stateDirectory, 'combined-tier-results.json');
  return (model, speed) => {
    if (model !== 'global.openai.gpt-6.2-sol' && model !== 'us.openai.gpt-6.2-sol') return;
    const tier = speed === 'fast' ? 'priority' : speed;
    if (tier !== 'priority' && tier !== 'ultrafast') return;
    // Use the same account-specific evidence as the picker. A successful re-probe
    // removes the restriction without requiring a service restart.
    let report;
    try {
      report = JSON.parse(readFileSync(resultsFile, 'utf8'));
    } catch (error) {
      if (error.code === 'ENOENT') return;
      throw error;
    }
    if (report.region === (config.region ?? 'us-east-1') && report.profile === (config.profile ?? 'default')
        && report.unavailable?.[model]?.includes(tier)) throw new UnsupportedSolSpeed(tier);
  };
}
