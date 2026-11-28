import { readFileSync } from 'node:fs';

// USD per 1M tokens.
export interface Price { input: number; output: number; cacheWrite: number; cacheRead: number }

const RATE_KEYS: (keyof Price)[] = ['input', 'output', 'cacheWrite', 'cacheRead'];

// Reads the `models` map from a pricing JSON file (see data/pricing.json).
export function loadPricing(file: string): Record<string, Price> {
  const parsed = JSON.parse(readFileSync(file, 'utf8')) as { models?: Record<string, Partial<Record<keyof Price, unknown>>> };
  const models = parsed.models ?? {};
  for (const [model, entry] of Object.entries(models)) {
    for (const rate of RATE_KEYS) {
      const v = entry?.[rate];
      if (typeof v !== 'number' || !Number.isFinite(v) || v < 0) {
        throw new Error(`Invalid pricing for model "${model}": ${rate} must be a finite non-negative number`);
      }
    }
  }
  return models as Record<string, Price>;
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
