import { readFileSync } from 'node:fs';
if (!process.argv[2]) throw new Error('Token file path required');
process.stdout.write(readFileSync(process.argv[2], 'utf8').trim());
