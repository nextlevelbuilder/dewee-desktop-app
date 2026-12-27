/**
 * The arithmetic of showing only part of a long list: where each row sits, which rows a
 * stretch of the list covers, and which rows stay mounted. No DOM, no React.
 */

/** Rows `start` (included) to `end` (not included). */
export interface RowRange {
  start: number;
  end: number;
}

/** Top of every row, then where a row after the last would start (rows are `gap` apart). */
export function rowOffsets(count: number, heightOf: (index: number) => number, gap: number): Float64Array {
  const offsets = new Float64Array(count + 1);
  let y = 0;
  for (let i = 0; i < count; i++) {
    offsets[i] = y;
    y += heightOf(i) + gap;
  }
  offsets[count] = y;
  return offsets;
}

/** The first index whose offset is greater than `y`. */
function firstAfter(offsets: Float64Array, y: number): number {
  let lo = 0;
  let hi = offsets.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if ((offsets[mid] as number) > y) hi = mid;
    else lo = mid + 1;
  }
  return lo;
}

/** The rows that touch the stretch from `top` to `bottom`; empty past either end of the list. */
export function rowsBetween(offsets: Float64Array, top: number, bottom: number): RowRange {
  const count = offsets.length - 1;
  if (count === 0 || bottom <= 0) return { start: 0, end: 0 };
  const start = Math.min(count, Math.max(0, firstAfter(offsets, top) - 1));
  return { start, end: Math.max(start, Math.min(count, firstAfter(offsets, bottom))) };
}

/** Height of the empty stretch standing in for rows `from` up to `to` (not included). */
export function skippedHeight(offsets: Float64Array, from: number, to: number, gap: number): number {
  return Math.max(0, (offsets[to] as number) - (offsets[from] as number) - gap);
}

/** Every row to mount, in order: the ranges together, clipped to the list. */
export function mountedRows(count: number, ranges: Iterable<RowRange>): number[] {
  const rows = new Set<number>();
  for (const { start, end } of ranges) for (let i = Math.max(0, start); i < Math.min(count, end); i++) rows.add(i);
  return [...rows].sort((a, b) => a - b);
}
