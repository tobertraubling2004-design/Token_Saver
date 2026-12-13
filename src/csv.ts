/** Parse up to `maxRows` CSV/TSV rows (RFC 4180 quotes, embedded newlines). */
export function parseCsv(text: string, delim: string, maxRows: number): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let quoted = false;
  for (let i = 0; i < text.length && rows.length < maxRows; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else quoted = false;
      } else field += c;
    } else if (c === '"' && field === '') quoted = true;
    else if (c === delim) {
      row.push(field);
      field = '';
    } else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
    } else field += c;
  }
  if ((field !== '' || row.length > 0) && rows.length < maxRows) rows.push([...row, field]);
  return rows;
}

export function detectDelimiter(firstLine: string): string {
  const counts = [',', ';', '\t', '|'].map((d) => [d, firstLine.split(d).length - 1] as const);
  return counts.sort((a, b) => b[1] - a[1])[0]?.[1] ? (counts[0]?.[0] as string) : ',';
}

function typeOf(values: string[]): string {
  const v = values.filter((x) => x !== '');
  if (v.length === 0) return 'empty';
  if (v.every((x) => /^-?\d+$/.test(x))) return 'int';
  if (v.every((x) => /^-?\d*[.,]?\d+(?:e[+-]?\d+)?$/i.test(x))) return 'float';
  if (v.every((x) => /^(?:true|false|yes|no|0|1)$/i.test(x))) return 'bool';
  if (v.every((x) => /^\d{4}-\d{2}-\d{2}(?:[T ][\d:.]+Z?)?$/.test(x) || /^\d{1,2}[./]\d{1,2}[./]\d{2,4}$/.test(x))) return 'date';
  return 'string';
}

const clip = (s: string, n = 24): string => JSON.stringify(s.length > n ? `${s.slice(0, n)}…` : s);

/** Columns with type, empties, distinct values (listed when few) and one sample. */
export function csvShape(text: string, ext: string): string {
  const firstLine = text.slice(0, text.indexOf('\n') >>> 0 || text.length);
  const delim = ext === '.tsv' ? '\t' : detectDelimiter(firstLine);
  const rows = parseCsv(text, delim, 5001);
  const header = rows[0] ?? [];
  const data = rows.slice(1);
  const total = text.split('\n').filter((l) => l.trim() !== '').length - 1;
  const out = [`${total} rows, ${header.length} cols, delimiter ${JSON.stringify(delim)}${data.length < total ? ` (types from first ${data.length})` : ''}`];
  header.slice(0, 60).forEach((name, c) => {
    const vals = data.map((r) => r[c] ?? '');
    const empties = vals.filter((v) => v === '').length;
    const distinct = new Set(vals.filter((v) => v !== ''));
    const type = typeOf(vals);
    const sample = [...distinct][0];
    const few = distinct.size <= 6 && data.length >= 10 ? ` one of ${[...distinct].map((v) => clip(v, 16)).join('|')}` : sample !== undefined ? ` e.g. ${clip(sample)}` : '';
    out.push(`${name || `#${c + 1}`}: ${type}${few}${empties > 0 ? ` (${empties} empty)` : ''}${distinct.size > 6 && distinct.size === vals.length - empties ? ' unique' : ''}`);
  });
  if (header.length > 60) out.push(`+${header.length - 60} cols`);
  return out.join('\n');
}
