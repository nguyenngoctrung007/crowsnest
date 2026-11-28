import { readFileSync } from 'node:fs';

// USD per 1M tokens.
export interface Price { input: number; output: number; cacheWrite: number; cacheRead: number }

// Reads the `models` map from a pricing JSON file (see data/pricing.json).
export function loadPricing(file: string): Record<string, Price> {
  const parsed = JSON.parse(readFileSync(file, 'utf8')) as { models?: Record<string, Price> };
  return parsed.models ?? {};
}

// Exact key wins; otherwise the longest key that is a prefix of the model id.
export function priceFor(model: string | null, table: Record<string, Price>): Price | null {
  if (model === null) return null;
  if (Object.hasOwn(table, model)) return table[model];
  let best: string | null = null;
  for (const key of Object.keys(table)) {
    if (model.startsWith(key) && (best === null || key.length > best.length)) best = key;
  }
  return best === null ? null : table[best];
}
