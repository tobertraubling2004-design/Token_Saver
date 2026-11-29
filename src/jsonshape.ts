const MAX_DEPTH = 5;
const MAX_KEYS = 40;

function sample(v: unknown): string {
  if (typeof v === 'string') return JSON.stringify(v.length > 28 ? `${v.slice(0, 28)}…` : v);
  return String(v);
}

function kind(v: unknown): string {
  if (v === null) return 'null';
  if (Array.isArray(v)) return 'array';
  return typeof v;
}

/** Merge several objects (array items) into one key → values map. */
function mergeObjects(items: unknown[]): Record<string, unknown[]> {
  const merged: Record<string, unknown[]> = {};
  for (const item of items) {
    if (item && typeof item === 'object' && !Array.isArray(item)) {
      for (const [k, val] of Object.entries(item)) (merged[k] ??= []).push(val);
    }
  }
  return merged;
}

function describe(values: unknown[], depth: number, indent: string, out: string[], label: string): void {
  const kinds = [...new Set(values.map(kind))];
  const first = values[0];
  if (kinds.length === 1 && kinds[0] === 'object' && depth < MAX_DEPTH) {
    out.push(`${indent}${label}object`);
    const merged = mergeObjects(values);
    const keys = Object.keys(merged);
    for (const k of keys.slice(0, MAX_KEYS)) {
      describe(merged[k] as unknown[], depth + 1, indent + '  ', out, `${k}: `);
      if (values.length > (merged[k] as unknown[]).length) out[out.length - 1] += '  (optional)';
    }
    if (keys.length > MAX_KEYS) out.push(`${indent}  … +${keys.length - MAX_KEYS} more keys`);
    return;
  }
  if (kinds.length === 1 && kinds[0] === 'array' && depth < MAX_DEPTH) {
    const lens = values.map((v) => (v as unknown[]).length);
    const items = values.flatMap((v) => (v as unknown[]).slice(0, 30));
    out.push(`${indent}${label}array[${Math.min(...lens)}${Math.min(...lens) === Math.max(...lens) ? '' : `–${Math.max(...lens)}`}]`);
    if (items.length > 0) describe(items, depth + 1, indent + '  ', out, 'items: ');
    return;
  }
  if (kinds.length === 1 && (kinds[0] === 'string' || kinds[0] === 'number' || kinds[0] === 'boolean')) {
    out.push(`${indent}${label}${kinds[0]}  e.g. ${sample(first)}`);
    return;
  }
  out.push(`${indent}${label}${kinds.join(' | ')}`);
}

/** Compact structural description of a JSON value (types, array lengths, one sample per leaf). */
export function jsonShape(value: unknown): string {
  const out: string[] = [];
  describe([value], 0, '', out, '');
  return out.join('\n');
}
