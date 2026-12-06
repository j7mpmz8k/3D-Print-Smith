// Pure OpenSCAD top-level numeric parameter extractor and in-place updater for
// the interactive parametric slider panel. Zero React imports.

const MAX_PARAMETERS = 24;

const PARAM_LINE_PATTERN =
  /^\s*([a-zA-Z_][a-zA-Z0-9_]*)\s*=\s*(-?(?:\d+\.?\d*|\.\d+))\s*;(?:\s*\/\/\s*(.*))?\s*$/;

const PARAM_REPLACE_PATTERN =
  /^(\s*[a-zA-Z_][a-zA-Z0-9_]*\s*=\s*)(-?(?:\d+\.?\d*|\.\d+))(\s*;(?:\s*\/\/.*)?\s*)$/;

const RANGE_THREE_PART_PATTERN =
  /\[\s*(-?(?:\d+\.?\d*|\.\d+))\s*:\s*(-?(?:\d+\.?\d*|\.\d+))\s*:\s*(-?(?:\d+\.?\d*|\.\d+))\s*\]/;

const RANGE_TWO_PART_PATTERN =
  /\[\s*(-?(?:\d+\.?\d*|\.\d+))\s*:\s*(-?(?:\d+\.?\d*|\.\d+))\s*\]/;

interface ScannerState {
  braceDepth: number;
  inBlockComment: boolean;
}

interface SliderBounds {
  min: number;
  max: number;
  step: number;
}

function cleanNumber(value: number): number {
  const rounded = Number(value.toFixed(4));
  if (Object.is(rounded, -0)) {
    return 0;
  }
  return rounded;
}

function formatNumberLiteral(value: number): string {
  return cleanNumber(value).toString();
}

function deriveStepForMagnitude(magnitude: number, hasFraction: boolean): number {
  if (magnitude > 0 && magnitude < 0.1) {
    return 0.01;
  }
  if (hasFraction || magnitude < 5) {
    return 0.1;
  }
  if (magnitude < 20) {
    return 0.5;
  }
  return 1;
}

function parseExplicitRange(comment: string, value: number): SliderBounds | null {
  const threePart = RANGE_THREE_PART_PATTERN.exec(comment);
  if (threePart !== null) {
    const rawMin = Number(threePart[1]);
    const rawStep = Number(threePart[2]);
    const rawMax = Number(threePart[3]);
    if (
      Number.isFinite(rawMin)
      && Number.isFinite(rawStep)
      && Number.isFinite(rawMax)
      && rawMax > rawMin
      && rawStep > 0
    ) {
      return {
        min: cleanNumber(Math.min(rawMin, value)),
        max: cleanNumber(Math.max(rawMax, value)),
        step: cleanNumber(rawStep),
      };
    }
  }

  const twoPart = RANGE_TWO_PART_PATTERN.exec(comment);
  if (twoPart !== null) {
    const rawMin = Number(twoPart[1]);
    const rawMax = Number(twoPart[2]);
    if (Number.isFinite(rawMin) && Number.isFinite(rawMax) && rawMax > rawMin) {
      const min = cleanNumber(Math.min(rawMin, value));
      const max = cleanNumber(Math.max(rawMax, value));
      const span = max - min;
      const hasFraction =
        !Number.isInteger(min) || !Number.isInteger(max) || !Number.isInteger(value);
      return {
        min,
        max,
        step: deriveStepForMagnitude(span / 4, hasFraction),
      };
    }
  }

  return null;
}

function deriveSliderBounds(value: number, comment: string): SliderBounds {
  const explicit = parseExplicitRange(comment, value);
  if (explicit !== null) {
    return explicit;
  }

  const hasFraction = !Number.isInteger(value);

  if (value > 0) {
    let min: number;
    if (value >= 1) {
      min = Math.max(1, Math.floor(value * 0.2));
    } else if (value >= 0.1) {
      min = Math.min(value, Math.max(0.1, Number((value * 0.2).toFixed(2))));
    } else {
      min = Number((value * 0.2).toFixed(3));
    }
    const max = Math.max(value * 3, value + 10);
    return {
      min: cleanNumber(min),
      max: cleanNumber(max),
      step: deriveStepForMagnitude(value, hasFraction),
    };
  }

  if (value === 0) {
    return {
      min: -50,
      max: 50,
      step: 1,
    };
  }

  const absValue = Math.abs(value);
  const min = Math.min(value * 3, value - 10);
  const max = Math.max(absValue * 3, absValue + 10);
  return {
    min: cleanNumber(min),
    max: cleanNumber(max),
    step: deriveStepForMagnitude(absValue, hasFraction),
  };
}

function advanceScannerLine(line: string, state: ScannerState): void {
  let inString = false;
  let escaped = false;
  let index = 0;

  while (index < line.length) {
    const ch = line[index];
    const next = index + 1 < line.length ? line[index + 1] : '';

    if (state.inBlockComment) {
      if (ch === '*' && next === '/') {
        state.inBlockComment = false;
        index += 2;
        continue;
      }
      index += 1;
      continue;
    }

    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      index += 1;
      continue;
    }

    if (ch === '/' && next === '/') {
      return;
    }
    if (ch === '/' && next === '*') {
      state.inBlockComment = true;
      index += 2;
      continue;
    }
    if (ch === '"') {
      inString = true;
      index += 1;
      continue;
    }
    if (ch === '{') {
      state.braceDepth += 1;
    } else if (ch === '}') {
      if (state.braceDepth > 0) {
        state.braceDepth -= 1;
      }
    }

    index += 1;
  }
}

export interface ScadParameter {
  name: string;
  value: number;
  min: number;
  max: number;
  step: number;
  comment: string;
  lineIndex: number;
}

/**
 * Extracts up to 24 unique top-level numeric parameter assignments from
 * OpenSCAD source code, ignoring `$`-prefixed special variables, block/line
 * comments, and assignments nested inside `{ ... }` blocks.
 */
export function extractScadParameters(scadCode: string): ScadParameter[] {
  const lines = scadCode.split(/\r?\n/);
  const params: ScadParameter[] = [];
  const seenNames = new Set<string>();
  const scanner: ScannerState = {
    braceDepth: 0,
    inBlockComment: false,
  };

  for (const [lineIndex, line] of lines.entries()) {
    if (
      params.length < MAX_PARAMETERS
      && scanner.braceDepth === 0
      && !scanner.inBlockComment
    ) {
      const match = PARAM_LINE_PATTERN.exec(line);
      if (match !== null) {
        const name = match[1];
        const value = Number(match[2]);
        const comment = match[3] !== undefined ? match[3].trim() : '';

        if (Number.isFinite(value) && !seenNames.has(name)) {
          seenNames.add(name);
          const bounds = deriveSliderBounds(value, comment);
          params.push({
            name,
            value,
            min: bounds.min,
            max: bounds.max,
            step: bounds.step,
            comment,
            lineIndex,
          });
        }
      }
    }

    advanceScannerLine(line, scanner);
  }

  return params;
}

/**
 * Replaces the numeric literal on the first top-level assignment line matching
 * `name`, preserving indentation, semicolon, and any trailing comment verbatim.
 */
export function updateScadParameter(
  scadCode: string,
  name: string,
  nextValue: number,
): string {
  if (!Number.isFinite(nextValue)) {
    throw new Error('Parameter value must be a finite number.');
  }

  const params = extractScadParameters(scadCode);
  let targetLineIndex = -1;
  for (const param of params) {
    if (param.name === name) {
      targetLineIndex = param.lineIndex;
      break;
    }
  }
  if (targetLineIndex < 0) {
    return scadCode;
  }

  const lineEnding = scadCode.includes('\r\n') ? '\r\n' : '\n';
  const lines = scadCode.split(/\r?\n/);
  const targetLine = lines[targetLineIndex];
  const match = PARAM_REPLACE_PATTERN.exec(targetLine);
  if (match === null) {
    return scadCode;
  }

  lines[targetLineIndex] = `${match[1]}${formatNumberLiteral(nextValue)}${match[3]}`;
  return lines.join(lineEnding);
}
