import { modelFamily, modelLabel } from '../format.ts';

// Short model label coloured by family, with the full id in a tooltip.
export function ModelBadge({ model }: { model: string | null }) {
  if (!model) return null;
  return <span class={`badge model-${modelFamily(model)}`} title={model}>{modelLabel(model)}</span>;
}
