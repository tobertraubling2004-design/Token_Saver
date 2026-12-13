/** Changed lines between two texts (LCS on lines), as `- old` / `+ new`. Falls back to a plain replace for huge inputs. */
export function lineDelta(a: string, b: string): string {
  const x = a.split('\n');
  const y = b.split('\n');
  // Trim common head and tail first: most edits are local.
  let s = 0;
  while (s < x.length && s < y.length && x[s] === y[s]) s++;
  let e = 0;
  while (e < x.length - s && e < y.length - s && x[x.length - 1 - e] === y[y.length - 1 - e]) e++;
  const xs = x.slice(s, x.length - e);
  const ys = y.slice(s, y.length - e);
  if (xs.length * ys.length > 4_000_000) return [...xs.map((l) => `- ${l}`), ...ys.map((l) => `+ ${l}`)].join('\n');
  const n = xs.length;
  const m = ys.length;
  const dp: Uint32Array[] = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) dp[i]![j] = xs[i] === ys[j] ? dp[i + 1]![j + 1]! + 1 : Math.max(dp[i + 1]![j]!, dp[i]![j + 1]!);
  const out: string[] = [];
  let i = 0;
  let j = 0;
  while (i < n || j < m) {
    if (i < n && j < m && xs[i] === ys[j]) {
      i++;
      j++;
    } else if (i < n && (j >= m || dp[i + 1]![j]! >= dp[i]![j + 1]!)) out.push(`- ${xs[i++]}`);
    else out.push(`+ ${ys[j++]}`);
  }
  return out.join('\n');
}
