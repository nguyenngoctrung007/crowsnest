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

// What may follow a pricing key in a model id: nothing, a date suffix (-20251001) or a tag such as [1m].
// Anything else (e.g. "-6" after "claude-opus-5") is a different model version and must not match.
const VERSION_BOUNDARY = /^(?:-20\d+|\[.*)?$/;

// Exact key wins; otherwise the longest key that is a prefix of the model id at a version boundary.
export function priceFor(model: string | null, table: Record<string, Price>): Price | null {
  if (model === null) return null;
  if (Object.hasOwn(table, model)) return table[model];
  let best: string | null = null;
  for (const key of Object.keys(table)) {
    if (model.startsWith(key) && VERSION_BOUNDARY.test(model.slice(key.length)) && (best === null || key.length > best.length)) best = key;
  }
  return best === null ? null : table[best];
}
