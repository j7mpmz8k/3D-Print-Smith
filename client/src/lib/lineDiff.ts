// Pure line-by-line LCS diff engine for the Version Compare modal.
// Uses exact dynamic-programming LCS up to 2000 middle lines (with common
// prefix/suffix trimming) and falls back to bounded-lookahead greedy alignment
// for larger files so browser rendering never stalls. Zero React imports.

const MAX_LCS_LINES = 2000;
const GREEDY_LOOKAHEAD = 64;

type DiffOp = 'same' | 'add' | 'remove';

function splitDiffLines(text: string): string[] {
  if (text.length === 0) {
    return [];
  }
  const normalized = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const withoutFinalBreak = normalized.endsWith('\n') ? normalized.slice(0, -1) : normalized;
  return withoutFinalBreak.split('\n');
}

function diffMiddleLcs(midOld: string[], midNew: string[]): DiffOp[] {
  const m = midOld.length;
  const n = midNew.length;
  const stride = n + 1;
  const dp = new Int32Array((m + 1) * stride);

  let i = m - 1;
  while (i >= 0) {
    let j = n - 1;
    const rowOffset = i * stride;
    const nextRowOffset = (i + 1) * stride;
    while (j >= 0) {
      if (midOld[i] === midNew[j]) {
        dp[rowOffset + j] = dp[nextRowOffset + j + 1] + 1;
      } else {
        const skipOld = dp[nextRowOffset + j];
        const skipNew = dp[rowOffset + j + 1];
        dp[rowOffset + j] = skipOld >= skipNew ? skipOld : skipNew;
      }
      j -= 1;
    }
    i -= 1;
  }

  const ops: DiffOp[] = [];
  let oi = 0;
  let ni = 0;
  while (oi < m || ni < n) {
    if (oi < m && ni < n && midOld[oi] === midNew[ni]) {
      ops.push('same');
      oi += 1;
      ni += 1;
    } else if (
      oi < m
      && (ni === n || dp[(oi + 1) * stride + ni] >= dp[oi * stride + ni + 1])
    ) {
      ops.push('remove');
      oi += 1;
    } else {
      ops.push('add');
      ni += 1;
    }
  }
  return ops;
}

function findWithinWindow(
  lines: string[],
  startIndex: number,
  target: string,
  maxSteps: number,
): number {
  const limit = Math.min(lines.length, startIndex + maxSteps);
  let idx = startIndex + 1;
  while (idx < limit) {
    if (lines[idx] === target) {
      return idx - startIndex;
    }
    idx += 1;
  }
  return -1;
}

function diffMiddleGreedy(midOld: string[], midNew: string[]): DiffOp[] {
  const ops: DiffOp[] = [];
  const m = midOld.length;
  const n = midNew.length;
  let oi = 0;
  let ni = 0;

  while (oi < m && ni < n) {
    if (midOld[oi] === midNew[ni]) {
      ops.push('same');
      oi += 1;
      ni += 1;
      continue;
    }

    const addDistance = findWithinWindow(midNew, ni, midOld[oi], GREEDY_LOOKAHEAD);
    const removeDistance = findWithinWindow(midOld, oi, midNew[ni], GREEDY_LOOKAHEAD);

    if (addDistance > 0 && (removeDistance < 0 || addDistance <= removeDistance)) {
      let step = 0;
      while (step < addDistance) {
        ops.push('add');
        ni += 1;
        step += 1;
      }
    } else if (removeDistance > 0) {
      let step = 0;
      while (step < removeDistance) {
        ops.push('remove');
        oi += 1;
        step += 1;
      }
    } else {
      ops.push('remove');
      ops.push('add');
      oi += 1;
      ni += 1;
    }
  }

  while (oi < m) {
    ops.push('remove');
    oi += 1;
  }
  while (ni < n) {
    ops.push('add');
    ni += 1;
  }

  return ops;
}

export type DiffLineKind = 'same' | 'add' | 'remove';

export interface DiffLine {
  kind: DiffLineKind;
  text: string;
  oldLineNumber: number | null;
  newLineNumber: number | null;
}

export interface DiffSummary {
  lines: DiffLine[];
  addedCount: number;
  removedCount: number;
}

/**
 * Computes a line-by-line diff between `oldText` and `newText`, returning
 * ordered `DiffLine` entries with 1-based old/new line numbers and total
 * added/removed line counts.
 */
export function computeLineDiff(oldText: string, newText: string): DiffSummary {
  const oldLines = splitDiffLines(oldText);
  const newLines = splitDiffLines(newText);

  let prefixLen = 0;
  const minLen = Math.min(oldLines.length, newLines.length);
  while (prefixLen < minLen && oldLines[prefixLen] === newLines[prefixLen]) {
    prefixLen += 1;
  }

  let suffixLen = 0;
  while (
    suffixLen < oldLines.length - prefixLen
    && suffixLen < newLines.length - prefixLen
    && oldLines[oldLines.length - 1 - suffixLen] === newLines[newLines.length - 1 - suffixLen]
  ) {
    suffixLen += 1;
  }

  const midOld = oldLines.slice(prefixLen, oldLines.length - suffixLen);
  const midNew = newLines.slice(prefixLen, newLines.length - suffixLen);

  let midOps: DiffOp[];
  if (midOld.length === 0) {
    midOps = new Array<DiffOp>(midNew.length).fill('add');
  } else if (midNew.length === 0) {
    midOps = new Array<DiffOp>(midOld.length).fill('remove');
  } else if (midOld.length <= MAX_LCS_LINES && midNew.length <= MAX_LCS_LINES) {
    midOps = diffMiddleLcs(midOld, midNew);
  } else {
    midOps = diffMiddleGreedy(midOld, midNew);
  }

  const resultLines: DiffLine[] = [];
  let addedCount = 0;
  let removedCount = 0;
  let oldNum = 1;
  let newNum = 1;

  let p = 0;
  while (p < prefixLen) {
    resultLines.push({
      kind: 'same',
      text: oldLines[p],
      oldLineNumber: oldNum,
      newLineNumber: newNum,
    });
    oldNum += 1;
    newNum += 1;
    p += 1;
  }

  let midOldIdx = 0;
  let midNewIdx = 0;
  for (const op of midOps) {
    switch (op) {
      case 'same':
        resultLines.push({
          kind: 'same',
          text: midOld[midOldIdx],
          oldLineNumber: oldNum,
          newLineNumber: newNum,
        });
        midOldIdx += 1;
        midNewIdx += 1;
        oldNum += 1;
        newNum += 1;
        break;
      case 'remove':
        resultLines.push({
          kind: 'remove',
          text: midOld[midOldIdx],
          oldLineNumber: oldNum,
          newLineNumber: null,
        });
        midOldIdx += 1;
        oldNum += 1;
        removedCount += 1;
        break;
      case 'add':
        resultLines.push({
          kind: 'add',
          text: midNew[midNewIdx],
          oldLineNumber: null,
          newLineNumber: newNum,
        });
        midNewIdx += 1;
        newNum += 1;
        addedCount += 1;
        break;
    }
  }

  let s = 0;
  const suffixStart = oldLines.length - suffixLen;
  while (s < suffixLen) {
    resultLines.push({
      kind: 'same',
      text: oldLines[suffixStart + s],
      oldLineNumber: oldNum,
      newLineNumber: newNum,
    });
    oldNum += 1;
    newNum += 1;
    s += 1;
  }

  return {
    lines: resultLines,
    addedCount,
    removedCount,
  };
}
