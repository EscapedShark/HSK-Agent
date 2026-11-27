import type { AutoGapConfig } from './types.ts';

const HOUR_MS = 3_600_000;

export const AUTO_GAP_DEFAULTS: AutoGapConfig = {
  enabled: false,
  entryEdgeBps: 80,
  takeProfitEdgeBps: 80,
  clipUsdt: 50,
  minClipUsdt: 20,
  maxInventoryUsdt: 100,
  budgetUsdt: 100,
  maxHoldMs: 24 * HOUR_MS,
  unwindEdgeBps: -30,
  hardUnwindMs: 48 * HOUR_MS,
  stopLossBps: 300,
  cooldownMs: 60_000,
};

export const URGENT_EXIT_EDGE_BPS = -100;

/** Auto-gap settings a user or a bounded review proposal may change, in engine units. */
export const AUTO_GAP_SETTING_KEYS = [
  'enabled', 'entryEdgeBps', 'takeProfitEdgeBps', 'clipUsdt', 'maxInventoryUsdt', 'cooldownMs', 'stopLossBps',
] as const;
export type AutoGapSettingKey = typeof AUTO_GAP_SETTING_KEYS[number];

/** Ranges the dashboard, the chat proposals and the AI review accept for user-adjustable settings. */
export const AUTO_GAP_LIMITS = {
  entryEdgeBps: [0, 1000],
  takeProfitEdgeBps: [0, 1000],
  clipUsdt: [AUTO_GAP_DEFAULTS.minClipUsdt, AUTO_GAP_DEFAULTS.budgetUsdt],
  maxInventoryUsdt: [AUTO_GAP_DEFAULTS.minClipUsdt, AUTO_GAP_DEFAULTS.budgetUsdt],
  cooldownMinutes: [1, 1440],
  stopLossBps: [50, 1000],
} as const;
