// Pure OpenSCAD top-level Customizer parameter extractor and in-place updater.
// Supports numeric sliders (`[min:max]` / `[min:step:max]`), string & numeric
// enums (`[a, b]` / `[10:Small, 20:Large]`), booleans, and single-line strings.
// Zero React imports.

const MAX_PARAMETERS = 24;
const MIN_EXPLICIT_STEP = 0.0001;
const MAX_PARAM_ABS_VALUE = 1e9;
const MAX_STRING_PARAM_LENGTH = 80;

const NUMERIC_LITERAL_PATTERN = /^-?(?:\d+\.?\d*|\.\d+)$/;

const NUM_PARAM_LINE_PATTERN =
  /^\s*([a-zA-Z_][a-zA-Z0-9_]*)\s*=\s*(-?(?:\d+\.?\d*|\.\d+))\s*;(?:\s*\/\/\s*(.*))?\s*$/;

const NUM_PARAM_REPLACE_PATTERN =
  /^(\s*[a-zA-Z_][a-zA-Z0-9_]*\s*=\s*)(-?(?:\d+\.?\d*|\.\d+))(\s*;(?:\s*\/\/.*)?\s*)$/;

const BOOL_PARAM_LINE_PATTERN =
  /^\s*([a-zA-Z_][a-zA-Z0-9_]*)\s*=\s*(true|false)\s*;(?:\s*\/\/\s*(.*))?\s*$/;

const BOOL_PARAM_REPLACE_PATTERN =
  /^(\s*[a-zA-Z_][a-zA-Z0-9_]*\s*=\s*)(true|false)(\s*;(?:\s*\/\/.*)?\s*)$/;

const STRING_PARAM_LINE_PATTERN =
  /^\s*([a-zA-Z_][a-zA-Z0-9_]*)\s*=\s*"((?:[^"\\\r\n]|\\.)*)"\s*;(?:\s*\/\/\s*(.*))?\s*$/;

const STRING_PARAM_REPLACE_PATTERN =
  /^(\s*[a-zA-Z_][a-zA-Z0-9_]*\s*=\s*)"(?:[^"\\\r\n]|\\.)*"(\s*;(?:\s*\/\/.*)?\s*)$/;

const RANGE_THREE_PART_PATTERN =
  /\[\s*(-?(?:\d+\.?\d*|\.\d+))\s*:\s*(-?(?:\d+\.?\d*|\.\d+))\s*:\s*(-?(?:\d+\.?\d*|\.\d+))\s*\]/;

const RANGE_TWO_PART_PATTERN =
  /\[\s*(-?(?:\d+\.?\d*|\.\d+))\s*:\s*(-?(?:\d+\.?\d*|\.\d+))\s*\]/;

const BRACKET_HINT_PATTERN = /\[([^\]\r\n]+)\]/;

interface ScadScannerState {
  braceDepth: number;
  inBlockComment: boolean;
  inString: boolean;
  escaped: boolean;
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

function clampParamNumber(value: number): number {
  const clamped = Math.max(-MAX_PARAM_ABS_VALUE, Math.min(MAX_PARAM_ABS_VALUE, value));
  return cleanNumber(clamped);
}

function formatNumberLiteral(value: number): string {
  if (value === 0) {
    return '0';
  }
  const decimals = Math.abs(value) < 1e-4 ? 10 : 6;
  const fixed = value.toFixed(decimals).replace(/(\.\d*?[1-9])0+$/, '$1').replace(/\.0+$/, '');
  if (fixed === '' || fixed === '0' || fixed === '-0') {
    throw new Error('Non-zero parameter value is too small to represent.');
  }
  return fixed;
}

function unescapeScadString(raw: string): string {
  let result = '';
  let index = 0;
  while (index < raw.length) {
    const ch = raw[index];
    if (ch === '\\' && index + 1 < raw.length) {
      const next = raw[index + 1];
      if (next === '\\' || next === '"') {
        result += next;
        index += 2;
        continue;
      }
    }
    result += ch;
    index += 1;
  }
  return result;
}

function stripSurroundingQuotes(token: string): string {
  const trimmed = token.trim();
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return unescapeScadString(trimmed.slice(1, -1));
  }
  return trimmed;
}

function splitBracketItems(inner: string): string[] {
  const items: string[] = [];
  let current = '';
  let inQuotes = false;
  let escaped = false;

  for (const ch of inner) {
    if (inQuotes) {
      current += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inQuotes = false;
      }
      continue;
    }
    if (ch === '"') {
      inQuotes = true;
      current += ch;
      continue;
    }
    if (ch === ',') {
      items.push(current.trim());
      current = '';
      continue;
    }
    current += ch;
  }
  items.push(current.trim());
  return items;
}

function splitOptionKeyAndLabel(item: string): { rawKey: string; rawLabel: string | null } {
  let inQuotes = false;
  let escaped = false;
  let index = 0;

  while (index < item.length) {
    const ch = item[index];
    if (inQuotes) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inQuotes = false;
      }
      index += 1;
      continue;
    }
    if (ch === '"') {
      inQuotes = true;
      index += 1;
      continue;
    }
    if (ch === ':') {
      return {
        rawKey: item.slice(0, index).trim(),
        rawLabel: item.slice(index + 1).trim(),
      };
    }
    index += 1;
  }

  return { rawKey: item.trim(), rawLabel: null };
}

function parseNumericEnum(comment: string): ScadEnumOption[] | null {
  const bracketMatch = BRACKET_HINT_PATTERN.exec(comment);
  if (bracketMatch === null || !bracketMatch[1].includes(',')) {
    return null;
  }

  const rawItems = splitBracketItems(bracketMatch[1]);
  if (rawItems.length < 2) {
    return null;
  }

  const options: ScadEnumOption[] = [];
  const seenValues = new Set<number>();

  for (const rawItem of rawItems) {
    if (rawItem.length === 0) {
      return null;
    }
    const { rawKey, rawLabel } = splitOptionKeyAndLabel(rawItem);
    if (!NUMERIC_LITERAL_PATTERN.test(rawKey)) {
      return null;
    }
    const numericVal = Number(rawKey);
    if (!Number.isFinite(numericVal) || Math.abs(numericVal) > MAX_PARAM_ABS_VALUE) {
      return null;
    }
    const cleanVal = Object.is(numericVal, -0) ? 0 : numericVal;
    if (seenValues.has(cleanVal)) {
      continue;
    }
    seenValues.add(cleanVal);
    const labelText =
      rawLabel !== null && rawLabel.length > 0
        ? stripControlChars(stripSurroundingQuotes(rawLabel))
        : rawKey;
    options.push({
      value: cleanVal,
      label: labelText.length > 0 ? labelText : rawKey,
    });
  }

  if (options.length < 2) {
    return null;
  }
  return options;
}

function parseStringEnum(comment: string): ScadEnumOption[] | null {
  const bracketMatch = BRACKET_HINT_PATTERN.exec(comment);
  if (bracketMatch === null || !bracketMatch[1].includes(',')) {
    return null;
  }

  const rawItems = splitBracketItems(bracketMatch[1]);
  if (rawItems.length < 2) {
    return null;
  }

  const options: ScadEnumOption[] = [];
  const seenValues = new Set<string>();

  for (const rawItem of rawItems) {
    if (rawItem.length === 0) {
      return null;
    }
    const { rawKey, rawLabel } = splitOptionKeyAndLabel(rawItem);
    const optionValue = stripControlChars(stripSurroundingQuotes(rawKey));
    if (optionValue.length === 0 || optionValue.length > MAX_STRING_PARAM_LENGTH) {
      return null;
    }
    if (seenValues.has(optionValue)) {
      continue;
    }
    seenValues.add(optionValue);
    const labelText =
      rawLabel !== null && rawLabel.length > 0
        ? stripControlChars(stripSurroundingQuotes(rawLabel))
        : optionValue;
    options.push({
      value: optionValue,
      label: labelText.length > 0 ? labelText : optionValue,
    });
  }

  if (options.length < 2) {
    return null;
  }
  return options;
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
      const min = clampParamNumber(Math.min(rawMin, value));
      const max = clampParamNumber(Math.max(rawMax, value));
      if (max > min) {
        return {
          min,
          max,
          step: Math.max(MIN_EXPLICIT_STEP, cleanNumber(rawStep)),
        };
      }
    }
  }

  const twoPart = RANGE_TWO_PART_PATTERN.exec(comment);
  if (twoPart !== null) {
    const rawMin = Number(twoPart[1]);
    const rawMax = Number(twoPart[2]);
    if (Number.isFinite(rawMin) && Number.isFinite(rawMax) && rawMax > rawMin) {
      const min = clampParamNumber(Math.min(rawMin, value));
      const max = clampParamNumber(Math.max(rawMax, value));
      if (max > min) {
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
      min: clampParamNumber(min),
      max: clampParamNumber(max),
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
    min: clampParamNumber(min),
    max: clampParamNumber(max),
    step: deriveStepForMagnitude(absValue, hasFraction),
  };
}

function parseCustomizerLine(line: string, lineIndex: number): CustomizerParam | null {
  const numMatch = NUM_PARAM_LINE_PATTERN.exec(line);
  if (numMatch !== null) {
    const name = numMatch[1];
    const value = Number(numMatch[2]);
    const comment = numMatch[3] !== undefined ? numMatch[3].trim() : '';
    if (!Number.isFinite(value) || Math.abs(value) > MAX_PARAM_ABS_VALUE) {
      return null;
    }

    const enumOptions = parseNumericEnum(comment);
    if (enumOptions !== null) {
      return {
        kind: 'enum',
        name,
        value: Object.is(value, -0) ? 0 : value,
        valueType: 'number',
        options: enumOptions,
        comment,
        lineIndex,
      };
    }

    const bounds = deriveSliderBounds(value, comment);
    return {
      kind: 'number',
      name,
      value,
      min: bounds.min,
      max: bounds.max,
      step: bounds.step,
      comment,
      lineIndex,
    };
  }

  const boolMatch = BOOL_PARAM_LINE_PATTERN.exec(line);
  if (boolMatch !== null) {
    const name = boolMatch[1];
    const value = boolMatch[2] === 'true';
    const comment = boolMatch[3] !== undefined ? boolMatch[3].trim() : '';
    return {
      kind: 'boolean',
      name,
      value,
      comment,
      lineIndex,
    };
  }

  const strMatch = STRING_PARAM_LINE_PATTERN.exec(line);
  if (strMatch !== null) {
    const name = strMatch[1];
    const value = unescapeScadString(strMatch[2]);
    const comment = strMatch[3] !== undefined ? strMatch[3].trim() : '';

    const enumOptions = parseStringEnum(comment);
    if (enumOptions !== null) {
      return {
        kind: 'enum',
        name,
        value,
        valueType: 'string',
        options: enumOptions,
        comment,
        lineIndex,
      };
    }

    if (value.length > MAX_STRING_PARAM_LENGTH) {
      return null;
    }
    return {
      kind: 'string',
      name,
      value,
      maxLength: MAX_STRING_PARAM_LENGTH,
      comment,
      lineIndex,
    };
  }

  return null;
}

function assertValidNumericParamValue(nextValue: number): void {
  if (!Number.isFinite(nextValue) || Math.abs(nextValue) > MAX_PARAM_ABS_VALUE) {
    throw new Error('Parameter value must be a finite number within [-1000000000, 1000000000].');
  }
}

function sanitizeStringParamValue(nextValue: string): string {
  const cleaned = stripControlChars(nextValue);
  if (cleaned.length > MAX_STRING_PARAM_LENGTH) {
    throw new Error(`String parameter must be at most ${MAX_STRING_PARAM_LENGTH} characters.`);
  }
  return escapeScadString(cleaned);
}

interface ScadEnumOption {
  value: string | number;
  label: string;
}

interface ScadParameter {
  name: string;
  value: number;
  min: number;
  max: number;
  step: number;
  comment: string;
  lineIndex: number;
}

export interface ScadNumberParam {
  kind: 'number';
  name: string;
  value: number;
  min: number;
  max: number;
  step: number;
  comment: string;
  lineIndex: number;
}

export interface ScadStringParam {
  kind: 'string';
  name: string;
  value: string;
  maxLength: number;
  comment: string;
  lineIndex: number;
}

export interface ScadBooleanParam {
  kind: 'boolean';
  name: string;
  value: boolean;
  comment: string;
  lineIndex: number;
}

export interface ScadEnumParam {
  kind: 'enum';
  name: string;
  value: string | number;
  valueType: 'string' | 'number';
  options: ScadEnumOption[];
  comment: string;
  lineIndex: number;
}

export type CustomizerParam =
  | ScadNumberParam
  | ScadStringParam
  | ScadBooleanParam
  | ScadEnumParam;

export function stripControlChars(input: string): string {
  let result = '';
  for (const ch of input) {
    const code = ch.codePointAt(0);
    if (
      code === undefined
      || code <= 0x1f
      || code === 0x7f
      || (code >= 0x80 && code <= 0x9f)
      || (code >= 0xd800 && code <= 0xdfff)
    ) {
      continue;
    }
    result += ch;
  }
  return result;
}

export function escapeScadString(input: string): string {
  let result = '';
  let index = 0;
  while (index < input.length) {
    const ch = input[index];
    if (ch === '\\') {
      const next = index + 1 < input.length ? input[index + 1] : '';
      if (next === 't' || next === 'n' || next === 'r') {
        result += `\\${next}`;
        index += 2;
        continue;
      }
      result += '\\\\';
      index += 1;
      continue;
    }
    if (ch === '"') {
      result += '\\"';
      index += 1;
      continue;
    }
    result += ch;
    index += 1;
  }
  return result;
}

export function createScadScanner(): ScadScannerState {
  return {
    braceDepth: 0,
    inBlockComment: false,
    inString: false,
    escaped: false,
  };
}

export function isScadParamLine(line: string): boolean {
  return (
    NUM_PARAM_LINE_PATTERN.test(line)
    || BOOL_PARAM_LINE_PATTERN.test(line)
    || STRING_PARAM_LINE_PATTERN.test(line)
  );
}

export function advanceScadScannerLine(line: string, state: ScadScannerState): void {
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

    if (state.inString) {
      if (state.escaped) {
        state.escaped = false;
      } else if (ch === '\\') {
        state.escaped = true;
      } else if (ch === '"') {
        state.inString = false;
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
      state.inString = true;
      state.escaped = false;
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

  // A trailing backslash inside a multi-line string escapes the newline itself.
  if (state.inString && state.escaped) {
    state.escaped = false;
  }
}

/**
 * Extracts up to 24 unique top-level OpenSCAD Customizer parameter assignments
 * (numbers, strings, booleans, and string/numeric enums), ignoring `$`-prefixed
 * special variables, block/line comments, multi-line strings, and assignments
 * nested inside `{ ... }` blocks.
 */
export function extractCustomizerParams(scadCode: string): CustomizerParam[] {
  const lines = scadCode.split(/\r?\n/);
  const params: CustomizerParam[] = [];
  const seenNames = new Set<string>();
  const scanner = createScadScanner();

  for (const [lineIndex, line] of lines.entries()) {
    if (params.length >= MAX_PARAMETERS) {
      break;
    }
    if (
      scanner.braceDepth === 0
      && !scanner.inBlockComment
      && !scanner.inString
    ) {
      const parsed = parseCustomizerLine(line, lineIndex);
      if (parsed !== null && !seenNames.has(parsed.name)) {
        seenNames.add(parsed.name);
        params.push(parsed);
        if (params.length >= MAX_PARAMETERS) {
          break;
        }
      }
    }

    advanceScadScannerLine(line, scanner);
  }

  return params;
}

/**
 * Replaces the literal on the first top-level Customizer assignment matching
 * `name`, preserving indentation, semicolon, line endings, and trailing comments.
 */
export function updateCustomizerParam(
  scadCode: string,
  name: string,
  nextValue: number | string | boolean,
): string {
  const params = extractCustomizerParams(scadCode);
  let targetParam: CustomizerParam | null = null;
  for (const param of params) {
    if (param.name === name) {
      targetParam = param;
      break;
    }
  }
  if (targetParam === null) {
    return scadCode;
  }

  const lineEnding = scadCode.includes('\r\n') ? '\r\n' : '\n';
  const lines = scadCode.split(/\r?\n/);
  const targetLine = lines[targetParam.lineIndex];

  switch (targetParam.kind) {
    case 'number': {
      if (typeof nextValue !== 'number') {
        throw new Error(`Parameter "${name}" requires a numeric value.`);
      }
      assertValidNumericParamValue(nextValue);
      const match = NUM_PARAM_REPLACE_PATTERN.exec(targetLine);
      if (match === null) {
        return scadCode;
      }
      lines[targetParam.lineIndex] = `${match[1]}${formatNumberLiteral(nextValue)}${match[3]}`;
      return lines.join(lineEnding);
    }
    case 'boolean': {
      if (typeof nextValue !== 'boolean') {
        throw new Error(`Parameter "${name}" requires a boolean value.`);
      }
      const match = BOOL_PARAM_REPLACE_PATTERN.exec(targetLine);
      if (match === null) {
        return scadCode;
      }
      lines[targetParam.lineIndex] = `${match[1]}${nextValue ? 'true' : 'false'}${match[3]}`;
      return lines.join(lineEnding);
    }
    case 'string': {
      if (typeof nextValue !== 'string') {
        throw new Error(`Parameter "${name}" requires a string value.`);
      }
      const escaped = sanitizeStringParamValue(nextValue);
      const match = STRING_PARAM_REPLACE_PATTERN.exec(targetLine);
      if (match === null) {
        return scadCode;
      }
      lines[targetParam.lineIndex] = `${match[1]}"${escaped}"${match[2]}`;
      return lines.join(lineEnding);
    }
    case 'enum': {
      if (targetParam.valueType === 'number') {
        if (typeof nextValue !== 'number') {
          throw new Error(`Parameter "${name}" requires a numeric enum value.`);
        }
        assertValidNumericParamValue(nextValue);
        const match = NUM_PARAM_REPLACE_PATTERN.exec(targetLine);
        if (match === null) {
          return scadCode;
        }
        lines[targetParam.lineIndex] = `${match[1]}${formatNumberLiteral(nextValue)}${match[3]}`;
        return lines.join(lineEnding);
      }
      if (typeof nextValue !== 'string') {
        throw new Error(`Parameter "${name}" requires a string enum value.`);
      }
      const escaped = sanitizeStringParamValue(nextValue);
      const match = STRING_PARAM_REPLACE_PATTERN.exec(targetLine);
      if (match === null) {
        return scadCode;
      }
      lines[targetParam.lineIndex] = `${match[1]}"${escaped}"${match[2]}`;
      return lines.join(lineEnding);
    }
  }
}

/**
 * Backwards-compatible extractor returning top-level numeric slider parameters
 * only (delegates to `extractCustomizerParams`).
 */
export function extractScadParameters(scadCode: string): ScadParameter[] {
  const customizerParams = extractCustomizerParams(scadCode);
  const numericParams: ScadParameter[] = [];
  for (const param of customizerParams) {
    if (param.kind === 'number') {
      numericParams.push({
        name: param.name,
        value: param.value,
        min: param.min,
        max: param.max,
        step: param.step,
        comment: param.comment,
        lineIndex: param.lineIndex,
      });
    }
  }
  return numericParams;
}

/**
 * Backwards-compatible numeric parameter updater (delegates to
 * `updateCustomizerParam`).
 */
export function updateScadParameter(
  scadCode: string,
  name: string,
  nextValue: number,
): string {
  assertValidNumericParamValue(nextValue);
  const customizerParams = extractCustomizerParams(scadCode);
  for (const param of customizerParams) {
    if (param.name === name) {
      if (param.kind === 'number' || (param.kind === 'enum' && param.valueType === 'number')) {
        return updateCustomizerParam(scadCode, name, nextValue);
      }
      return scadCode;
    }
  }
  return scadCode;
}
