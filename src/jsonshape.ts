const MAX_DEPTH = 6;
const MAX_KEYS = 30;
/** Objects with more keys than this whose values all share one kind are maps (ids, versions, dates). */
const MAP_KEYS = 16;

function sample(v: unknown): string {
  if (typeof v === 'string') return JSON.stringify(v.length > 24 ? `${v.slice(0, 24)}…` : v);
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

const lenRange = (lens: number[]): string => {
  const lo = Math.min(...lens);
  const hi = Math.max(...lens);
  return lo === hi ? String(lo) : `${lo}-${hi}`;
};

/**
 * Terse notation: `key: sample` for leaves (type follows from the sample), `key?` optional,
 * `key[n]` arrays, `key:` followed by indented children for objects.
 */
function describe(values: unknown[], depth: number, indent: string, out: string[], label: string): void {
  const kinds = [...new Set(values.map(kind))];
  const only = kinds.length === 1 ? kinds[0] : undefined;
  if (only === 'object' && depth < MAX_DEPTH) {
    const merged = mergeObjects(values);
    const keys = Object.keys(merged);
    const vals = Object.values(merged).flat();
    if (keys.length > MAP_KEYS && new Set(vals.map(kind)).size === 1) {
      out.push(`${indent}${label}{${keys.length} keys e.g. ${JSON.stringify(keys[0])}}:`);
      describe(vals.slice(0, 400), depth + 1, `${indent} `, out, '*');
      return;
    }
    if (label) out.push(`${indent}${label}:${keys.length === 0 ? ' {}' : ''}`);
    const childIndent = label ? `${indent} ` : indent;
    for (const k of keys.slice(0, MAX_KEYS)) {
      const vals = merged[k] as unknown[];
      describe(vals, depth + 1, childIndent, out, values.length > vals.length ? `${k}?` : k);
    }
    if (keys.length > MAX_KEYS) out.push(`${childIndent}+${keys.length - MAX_KEYS} keys`);
    return;
  }
  if (only === 'array' && depth < MAX_DEPTH) {
    const arrs = values as unknown[][];
    const items = arrs.flatMap((v) => v.slice(0, 30));
    const name = `${label}[${lenRange(arrs.map((v) => v.length))}]`;
    const itemKinds = [...new Set(items.map(kind))];
    if (items.length === 0) out.push(`${indent}${name}`);
    else if (itemKinds.length === 1 && itemKinds[0] !== 'object' && itemKinds[0] !== 'array') out.push(`${indent}${name}: ${itemKinds[0] === 'null' ? 'null' : sample(items[0])}`);
    else if (itemKinds.length === 1 && itemKinds[0] === 'object') {
      out.push(`${indent}${name}:`);
      describe(items, depth + 1, `${indent} `, out, '');
    } else describe(items, depth + 1, indent, out, name);
    return;
  }
  const lbl = label ? `${label}: ` : '';
  if (only === 'string' || only === 'number' || only === 'boolean') {
    out.push(`${indent}${lbl}${sample(values[0])}`);
    return;
  }
  const nonNull = values.find((v) => v !== null && typeof v !== 'object');
  out.push(`${indent}${lbl}${kinds.join('|')}${nonNull !== undefined ? ` e.g. ${sample(nonNull)}` : ''}`);
}

/** Compact structural description of a JSON value (array lengths, optional keys, one sample per leaf). */
export function jsonShape(value: unknown): string {
  const out: string[] = [];
  describe([value], 0, '', out, '');
  return out.join('\n');
}
