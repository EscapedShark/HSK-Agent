import assert from 'node:assert/strict';
import { test } from 'node:test';
import { redactSecrets } from '../../src/agent/redact.ts';

const example12 = `${Array(11).fill('abandon').join(' ')} about`;
const example24 = `${Array(23).fill('abandon').join(' ')} art`;
const sampleHex = '0123456789abcdef'.repeat(4);
const hidden = '[敏感信息已隐藏]';

test('redacts English mnemonic-like runs with surrounding text and flexible separators', () => {
  assert.deepEqual(redactSecrets(`不要传播${example12}，请删除。`), {
    text: `不要传播${hidden}，请删除。`, found: true,
  });
  assert.deepEqual(redactSecrets(`Sample: ${example24.replaceAll(' ', '\n')}. End.`), {
    text: `Sample: ${hidden}. End.`, found: true,
  });
  assert.deepEqual(redactSecrets(JSON.stringify({ value: example12.replaceAll(' ', '\t') })), {
    text: JSON.stringify({ value: hidden }), found: true,
  });
  assert.deepEqual(redactSecrets(JSON.stringify(example12.split(' '))), {
    text: JSON.stringify([hidden]), found: true,
  });
});

test('redacts mnemonic-like standalone and labeled phrases beyond the English wordlist', () => {
  const localized = '的 一 是 在 不 了 有 和 人 这 中 大';
  assert.deepEqual(redactSecrets(localized), { text: hidden, found: true });
  const mock = 'alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu';
  assert.deepEqual(redactSecrets(`seed phrase is ${mock}. Delete it.`), {
    text: `seed phrase is ${hidden}. Delete it.`, found: true,
  });
  assert.deepEqual(redactSecrets(`Value: “${mock}”`), { text: `Value: “${hidden}”`, found: true });
});

test('redacts bare and prefixed private keys, configured keys, and token-shaped API keys', () => {
  const configured = 'offline-specific-value';
  const token = `sk-proj-${'x'.repeat(24)}`;
  const input = `私钥：0x${sampleHex.toUpperCase()}，备份：${sampleHex}。 Key ${configured} or ${token}`;
  assert.deepEqual(redactSecrets(input, configured), {
    text: `私钥：${hidden}，备份：${hidden}。 Key ${hidden} or ${hidden}`, found: true,
  });
});

test('preserves public token addresses and ordinary Chinese and English requests', () => {
  const samples = [
    `查一下 0x${sampleHex.slice(0, 40)} 的地址。`,
    '我现在的持仓是多少？',
    'Show pending orders and tell me how much I have invested today.',
    'Please check my market orders',
  ];
  for (const text of samples) assert.deepEqual(redactSecrets(text), { text, found: false });
});
