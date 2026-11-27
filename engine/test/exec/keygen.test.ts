import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseEnv } from 'node:util';
import test from 'node:test';
import type { Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

const cli = new URL('../../scripts/keygen.ts', import.meta.url).href;
const launch = `import {runKeygen} from ${JSON.stringify(cli)};
  try { runKeygen(process.argv.slice(2), process.argv[1]); }
  catch (e) { console.error(e.message); process.exitCode = 1; }`;
function keygen(envPath: string, ...args: string[]) {
  const out = spawnSync(process.execPath, ['--input-type=module', '-e', launch, '--', envPath, ...args], { encoding: 'utf8' });
  assert.ok(!/(?:0x)?[0-9a-f]{64}/i.test(out.stdout + out.stderr), 'stdout/stderr contained a 64-hex value');
  return out;
}

test('keygen creates the file from the template, emits only the address on stdout, preserves the key until --force', t => {
  const dir = mkdtempSync(join(tmpdir(), 'hsk-keygen-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, '.env');
  writeFileSync(path + '.example', 'OWNER_ADDRESS=keep\r\nOPERATOR_PRIVATE_KEY= # unused\r\n');
  const first = keygen(path);
  assert.equal(first.status, 0);
  const original = readFileSync(path, 'utf8');
  const originalKey = parseEnv(original).OPERATOR_PRIVATE_KEY as Hex;
  const originalAddress = privateKeyToAccount(originalKey).address;
  assert.equal(first.stdout.trim(), originalAddress);
  assert.match(first.stderr, /HSK only.*Never send USDT.*Never share .env/);
  assert.ok(original.includes('OWNER_ADDRESS=keep\r\n'));
  const refused = keygen(path);
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /--force/);
  assert.ok(original === readFileSync(path, 'utf8'), 'refusal changed .env');
  const rotated = keygen(path, '--force');
  assert.equal(rotated.status, 0);
  const updated = readFileSync(path, 'utf8');
  assert.ok(updated.split(/\r?\n/).some(line => /^# OLD_OPERATOR_PRIVATE_KEY_\d+=/.test(line) && line.endsWith(originalKey)));
  assert.equal(updated.match(/^OPERATOR_PRIVATE_KEY=/gm)?.length, 1);
  assert.equal(rotated.stdout.trim(), privateKeyToAccount(parseEnv(updated).OPERATOR_PRIVATE_KEY as Hex).address);
  assert.notEqual(rotated.stdout.trim(), originalAddress);
});

test('forced key rotation leaves unrelated multiline dotenv values intact on an ambiguous input', t => {
  const dir = mkdtempSync(join(tmpdir(), 'hsk-keygen-layout-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, '.env');
  const source = 'MESSAGE="first line\nOPERATOR_PRIVATE_KEY=part-of-message\nlast line"\nOPERATOR_PRIVATE_KEY=\n';
  writeFileSync(path, source);
  const result = keygen(path, '--force');
  assert.equal(result.status, 1);
  assert.match(result.stderr, /safely update/);
  assert.ok(source === readFileSync(path, 'utf8'), 'refusal changed .env');
});
