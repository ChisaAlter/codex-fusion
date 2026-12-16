#!/usr/bin/env node
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { main, runFusion } from './fusion.mjs';

// Keep the original entry point, exports and unconfigured Codex connection profile.
export { resolveModernCodexExe } from './agent-adapters.mjs';
export { extractSessionKey, inspectRecentReviewHistory } from './review-history.mjs';
export { extractReviewVerdict } from './review-protocol.mjs';

export function runCodexBridge(options = {}) {
  return runFusion(options, true);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main(process.argv.slice(2), true);
}
