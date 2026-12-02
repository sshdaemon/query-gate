#!/usr/bin/env node
// SessionStart: tells the session when query-gate isn't usable, so it asks instead of failing
// quietly. The guard hook works either way.
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

const problems = [];
const onPath = String(process.env.PATH ?? '')
  .split(':')
  .some(dir => dir && existsSync(join(dir, 'query-gate')));
if (!onPath) {
  problems.push(
    'the query-gate command is not installed (in its checkout: npm install && npm run install:packed), so its MCP tools are unavailable',
  );
}
const config = resolve(
  process.env.QUERY_GATE_CONFIG ?? join(homedir(), '.query-gate', 'config.json'),
);
if (!existsSync(config))
  problems.push(`there is no config at ${config} (copy config.example.json there and edit it)`);

if (problems.length > 0) {
  const text = `query-gate is not ready: ${problems.join('; ')}. Tell the person before relying on it; database questions go to them as plain queries until then.`;
  process.stdout.write(
    JSON.stringify({
      hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: text },
    }),
  );
}
