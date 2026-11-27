import { randomUUID } from 'node:crypto';
import { closeSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { parseEnv } from 'node:util';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { redactError, repoEnvPath } from '../src/exec/security.ts';

export function generateOperatorKey(envPath = repoEnvPath, force = false) {
  const lockPath = envPath + '.keygen.lock';
  const temp = envPath + '.keygen.' + randomUUID();
  // Serialize concurrent generators, then replace the complete file atomically.
  let lock: number;
  try {
    lock = openSync(lockPath, 'wx', 0o600);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new Error('Another keygen holds the .env keygen lock');
    throw error;
  }
  try {
    let source: string;
    try {
      source = readFileSync(envPath, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      source = readFileSync(envPath + '.example', 'utf8');
    }
    if (source.includes('\0') || source.includes('\uFFFD')) throw new Error('The .env file must be UTF-8 text before key rotation');
    const assignment = /^\s*(?:export\s+)?OPERATOR_PRIVATE_KEY\s*=(.*)$/;
    const before = parseEnv(source);
    if (before.OPERATOR_PRIVATE_KEY && !force) {
      throw new Error('OPERATOR_PRIVATE_KEY is already set; use --force to rotate it');
    }
    const eol = source.includes('\r\n') ? '\r\n' : '\n';
    const lines = source.split(/\r?\n/);
    const preserved: string[] = [];
    let backupTimestamp = Date.now();
    for (const line of lines) {
      const match = assignment.exec(line);
      if (!match) { preserved.push(line); continue; }
      const value = match[1].trimStart();
      if ((value.startsWith('"') || value.startsWith("'") || value.startsWith('`')) && !value.slice(1).includes(value[0])) {
        throw new Error('OPERATOR_PRIVATE_KEY must occupy a single line before rotation');
      }
      if (parseEnv(line).OPERATOR_PRIVATE_KEY) {
        if (!force) throw new Error('OPERATOR_PRIVATE_KEY is already set; use --force to rotate it');
        preserved.push(`# OLD_OPERATOR_PRIVATE_KEY_${backupTimestamp++}=${match[1]}`);
      }
    }
    const key = generatePrivateKey();
    const { address } = privateKeyToAccount(key);
    if (preserved.at(-1) === '') preserved.pop();
    preserved.push(`OPERATOR_PRIVATE_KEY=${key}`, '');
    const updated = preserved.join(eol);
    const after = parseEnv(updated);
    // A key-looking line can occur inside another setting's multiline quoted value.
    // Verify the resulting dotenv interpretation before replacing the original file.
    const otherSettings = new Set([...Object.keys(before), ...Object.keys(after)]);
    otherSettings.delete('OPERATOR_PRIVATE_KEY');
    if (after.OPERATOR_PRIVATE_KEY !== key || [...otherSettings].some(name => before[name] !== after[name])) {
      throw new Error('Cannot safely update OPERATOR_PRIVATE_KEY in this .env layout');
    }
    writeFileSync(temp, updated, { flag: 'wx', mode: 0o600 });
    renameSync(temp, envPath);
    return address;
  } finally {
    try {
      rmSync(temp, { force: true });
    } finally {
      closeSync(lock);
      rmSync(lockPath);
    }
  }
}

export function runKeygen(args: string[], envPath = repoEnvPath) {
  if (args.length > 1 || (args.length === 1 && args[0] !== '--force')) throw new Error('Usage: node scripts/keygen.ts [--force]');
  console.log(generateOperatorKey(envPath, args[0] === '--force'));
  console.error('Fund this address with HSK only. Never send USDT here. Never share .env.');
}

if (import.meta.main) {
  try {
    runKeygen(process.argv.slice(2));
  } catch (error) {
    console.error(redactError(error));
    process.exitCode = 1;
  }
}
