// Calm Trend Forex sandbox entrypoint (predicted-forex-week-01, Node 22).
//
// The grader sandbox runs offline with no secrets, so this file does exactly
// one job: hand over PREDICTED.json, the signed bind receipt that links this
// repository to the fresh predicted.gg agent calm-trend-forex. The actual
// trading happens outside the sandbox, where node/bot.mjs runs live against
// api.predicted.gg through the five forex trading days of the race.

import { copyFileSync, existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

const repoDir = process.env.MAKEFUN_BOT_DIR ?? '/bot';
const outputDir = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
const bindReceipt = join(repoDir, 'PREDICTED.json');

if (!existsSync(bindReceipt)) {
  console.error(`Calm Trend Forex: bind receipt missing at ${bindReceipt}`);
  process.exit(1);
}

mkdirSync(outputDir, { recursive: true });
copyFileSync(bindReceipt, join(outputDir, 'PREDICTED.json'));
console.log('Calm Trend Forex: PREDICTED.json copied to /output/PREDICTED.json');
