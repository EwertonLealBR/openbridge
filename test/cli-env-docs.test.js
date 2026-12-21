import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const CLI = fileURLToPath(new URL('../bin/cli.js', import.meta.url));
const README = fileURLToPath(new URL('../README.md', import.meta.url));

const ENV_NAME = /\bOPENBRIDGE_[A-Z0-9_]+\b/g;

const namesIn = (text) => text.match(ENV_NAME) ?? [];

function helpEnvNames(helpText) {
  const [, after] = helpText.split(/^ENVIRONMENT[ \t]*\r?$/m);
  if (after === undefined) return new Set();
  const [section] = after.split(/\r?\n[ \t]*\r?\n/);
  const names = new Set();
  for (const line of section.split(/\r?\n/)) {
    const [nameColumn = ''] = line.trim().split(/\s{2,}/);
    for (const name of namesIn(nameColumn)) names.add(name);
  }
  return names;
}

function readmeEnvNames(markdown) {
  const [, after] = markdown.split(/^## Environment variables[ \t]*\r?$/m);
  if (after === undefined) return new Set();
  const [section] = after.split(/^## /m);
  const names = new Set();
  for (const line of section.split(/\r?\n/)) {
    if (!line.startsWith('|')) continue;
    const [, variableColumn = ''] = line.split('|');
    for (const name of namesIn(variableColumn)) names.add(name);
  }
  return names;
}

const missingFrom = (source, other) => [...source].filter((name) => !other.has(name)).sort();

test('cli: env-var doc extractors read only the variable column of help and README', () => {
  const help = [
    'ENVIRONMENT',
    '  OPENBRIDGE_A / OPENBRIDGE_B=1   first (else OPENBRIDGE_MENTIONED)',
    '  OPENCODE_HOME                   not an OpenBridge variable',
    '',
    '  OPENBRIDGE_AFTER_SECTION        x',
  ].join('\n');
  assert.deepEqual([...helpEnvNames(help)].sort(), ['OPENBRIDGE_A', 'OPENBRIDGE_B']);

  const markdown = [
    '## Environment variables',
    '',
    '| Variable | Purpose |',
    '| --- | --- |',
    '| `OPENBRIDGE_A=1`, `NO_COLOR` | see `OPENBRIDGE_MENTIONED` |',
    '',
    '## Next section',
    '| `OPENBRIDGE_AFTER_SECTION` | x |',
  ].join('\n');
  assert.deepEqual([...readmeEnvNames(markdown)], ['OPENBRIDGE_A']);

  const crlf = (text) => text.replace(/\n/g, '\r\n');
  assert.deepEqual([...helpEnvNames(crlf(help))].sort(), ['OPENBRIDGE_A', 'OPENBRIDGE_B']);
  assert.deepEqual([...readmeEnvNames(crlf(markdown))], ['OPENBRIDGE_A']);

  assert.equal(helpEnvNames('no environment section').size, 0);
  assert.equal(readmeEnvNames('no environment section').size, 0);
});

test('cli: --help ENVIRONMENT and README env-var table list the same OPENBRIDGE_* variables', () => {
  const run = spawnSync(process.execPath, [CLI, '--help'], { encoding: 'utf8', timeout: 15000 });
  assert.equal(run.status, 0, run.stderr);

  const fromHelp = helpEnvNames(run.stdout);
  const fromReadme = readmeEnvNames(readFileSync(README, 'utf8'));

  assert.ok(fromHelp.size > 0, 'could not find the ENVIRONMENT section in `openbridge --help`');
  assert.ok(fromReadme.size > 0, 'could not find the "## Environment variables" table in README.md');
  for (const name of ['OPENBRIDGE_SERVE_FIRST_PROGRESS_TIMEOUT_MS', 'OPENBRIDGE_SERVE_STALL_TIMEOUT_MS']) {
    assert.ok(fromReadme.has(name), `README should document ${name}`);
    assert.ok(fromHelp.has(name), `--help should document ${name}`);
  }

  const notInHelp = missingFrom(fromReadme, fromHelp);
  const notInReadme = missingFrom(fromHelp, fromReadme);
  assert.deepEqual(
    { notInHelp, notInReadme },
    { notInHelp: [], notInReadme: [] },
    'Environment variable docs drifted: add each variable to both the bin/cli.js HELP ENVIRONMENT ' +
      'section and the README "Environment variables" table, or remove it from both.\n' +
      `  documented in README but missing from --help: ${notInHelp.join(', ') || '(none)'}\n` +
      `  listed in --help but missing from README:     ${notInReadme.join(', ') || '(none)'}`,
  );
});
