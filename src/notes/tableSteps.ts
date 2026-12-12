/**
 * Splits any table change into steps the table-edit engine can apply (pure).
 *
 * `applyTableEdit` takes one contiguous structural change per edit: rows *or*
 * columns inserted or deleted in one place, or cell text. A Markdown edit can
 * do several at once (a column added and two rows removed, rows added in two
 * places, a row moved). `planTableSteps` returns the in-between grids that get
 * there one supported change at a time:
 *
 *  1. Columns, matched by their header cell (longest common subsequence):
 *     unmatched current columns are deleted, one contiguous run at a time from
 *     the right; then unmatched desired columns are inserted, empty, from the
 *     left.
 *  2. Rows, matched by their cells in the columns that survived step 1: the
 *     same, deletes then empty inserts.
 *  3. Cell text, all at once.
 *
 * Matching is only about keeping each row's and column's identity where it is
 * obviously the same one (so a concurrent edit in Notes lands where expected);
 * the final grid is always exactly `desired`, whatever matched. When nothing
 * matches on an axis, the first rows (or columns) are kept by position, so a
 * table never passes through zero rows or columns.
 */

type Grid = string[][];

export function planTableSteps(current: readonly (readonly string[])[], desired: readonly (readonly string[])[]): Grid[] {
  const rowsWanted = desired.length;
  const colsWanted = desired[0]?.length ?? 0;
  if (rowsWanted === 0 || colsWanted === 0 || desired.some((row) => row.length !== colsWanted)) {
    throw new Error("planTableSteps: the wanted table is empty or ragged");
  }
  const steps: Grid[] = [];
  let grid: Grid = current.map((row) => [...row]);
  const push = (): void => {
    steps.push(grid.map((row) => [...row]));
  };

  // 1. Columns.
  const currentHeader = grid[0] ?? [];
  const desiredHeader = desired[0]!;
  let colPairs = lcsPairs(currentHeader, desiredHeader);
  if (colPairs.length === 0) {
    colPairs = positional(currentHeader.length, desiredHeader.length);
  }
  for (const run of unmatchedRuns(currentHeader.length, new Set(colPairs.map(([c]) => c))).reverse()) {
    grid = grid.map((row) => row.filter((_, c) => c < run.start || c >= run.start + run.count));
    push();
  }
  const keptDesiredCols = new Set(colPairs.map(([, d]) => d));
  for (const run of unmatchedRuns(desiredHeader.length, keptDesiredCols)) {
    // Every desired column before `run.start` is in place by now.
    grid = grid.map((row) => [...row.slice(0, run.start), ...Array.from({ length: run.count }, () => ""), ...row.slice(run.start)]);
    push();
  }

  // 2. Rows, keyed by the cells of columns that were there before step 1.
  const key = (row: readonly string[]): string => JSON.stringify([...keptDesiredCols].sort((a, b) => a - b).map((c) => row[c] ?? ""));
  let rowPairs = lcsPairs(grid.map(key), desired.map(key));
  if (rowPairs.length === 0) {
    rowPairs = positional(grid.length, desired.length);
  }
  for (const run of unmatchedRuns(grid.length, new Set(rowPairs.map(([c]) => c))).reverse()) {
    grid = grid.filter((_, r) => r < run.start || r >= run.start + run.count);
    push();
  }
  for (const run of unmatchedRuns(desired.length, new Set(rowPairs.map(([, d]) => d)))) {
    const blank = Array.from({ length: colsWanted }, () => "");
    grid = [...grid.slice(0, run.start), ...Array.from({ length: run.count }, () => [...blank]), ...grid.slice(run.start)];
    push();
  }

  // 3. Cell text.
  if (JSON.stringify(grid) !== JSON.stringify(desired)) {
    grid = desired.map((row) => [...row]);
    push();
  }
  return steps;
}

/** Index pairs [a, b] of a longest common subsequence of `a` and `b`. */
function lcsPairs(a: readonly string[], b: readonly string[]): [number, number][] {
  const n = a.length;
  const m = b.length;
  const table = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0));
  for (let i = n - 1; i >= 0; i -= 1) {
    for (let j = m - 1; j >= 0; j -= 1) {
      table[i]![j] = a[i] === b[j] ? table[i + 1]![j + 1]! + 1 : Math.max(table[i + 1]![j]!, table[i]![j + 1]!);
    }
  }
  const pairs: [number, number][] = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      pairs.push([i, j]);
      i += 1;
      j += 1;
    } else if (table[i + 1]![j]! >= table[i]![j + 1]!) {
      i += 1;
    } else {
      j += 1;
    }
  }
  return pairs;
}

function positional(n: number, m: number): [number, number][] {
  return Array.from({ length: Math.min(n, m) }, (_, i) => [i, i]);
}

/** Contiguous runs of indices in [0, length) not in `kept`, ascending. */
function unmatchedRuns(length: number, kept: ReadonlySet<number>): { start: number; count: number }[] {
  const runs: { start: number; count: number }[] = [];
  for (let i = 0; i < length; i += 1) {
    if (kept.has(i)) continue;
    const last = runs[runs.length - 1];
    if (last && last.start + last.count === i) last.count += 1;
    else runs.push({ start: i, count: 1 });
  }
  return runs;
}
