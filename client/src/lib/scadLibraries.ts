// Pure OpenSCAD standard library (MCAD & BOSL2) detection, archive unpacking,
// and virtual filesystem mounting helpers. Zero React imports.

import { unzipSync } from 'three/examples/jsm/libs/fflate.module.js';

const MCAD_DIRECTIVE_PATTERN =
  /(?:^|[^a-zA-Z0-9_$])(?:include|use)\s*<\s*MCAD\/[^\s>\r\n][^>\r\n]*>/;
const BOSL2_DIRECTIVE_PATTERN =
  /(?:^|[^a-zA-Z0-9_$])(?:include|use)\s*<\s*BOSL2\/[^\s>\r\n][^>\r\n]*>/;

function maskCommentsAndStrings(scadCode: string): string {
  const output: string[] = [];
  let inLineComment = false;
  let inBlockComment = false;
  let inString = false;
  let escaped = false;
  let index = 0;

  while (index < scadCode.length) {
    const ch = scadCode[index];
    const next = index + 1 < scadCode.length ? scadCode[index + 1] : '';

    if (inLineComment) {
      if (ch === '\n') {
        inLineComment = false;
        output.push('\n');
      } else if (ch === '\r') {
        output.push('\r');
      } else {
        output.push(' ');
      }
      index += 1;
      continue;
    }

    if (inBlockComment) {
      if (ch === '*' && next === '/') {
        inBlockComment = false;
        output.push(' ', ' ');
        index += 2;
        continue;
      }
      if (ch === '\n' || ch === '\r') {
        output.push(ch);
      } else {
        output.push(' ');
      }
      index += 1;
      continue;
    }

    if (inString) {
      if (escaped) {
        escaped = false;
        output.push(ch === '\n' || ch === '\r' ? ch : ' ');
      } else if (ch === '\\') {
        escaped = true;
        output.push(' ');
      } else if (ch === '"') {
        inString = false;
        output.push('"');
      } else {
        output.push(ch === '\n' || ch === '\r' ? ch : ' ');
      }
      index += 1;
      continue;
    }

    if (ch === '/' && next === '/') {
      inLineComment = true;
      output.push(' ', ' ');
      index += 2;
      continue;
    }
    if (ch === '/' && next === '*') {
      inBlockComment = true;
      output.push(' ', ' ');
      index += 2;
      continue;
    }
    if (ch === '"') {
      inString = true;
      escaped = false;
      output.push('"');
      index += 1;
      continue;
    }

    output.push(ch);
    index += 1;
  }

  return output.join('');
}

function hasControlChars(value: string): boolean {
  for (const ch of value) {
    const code = ch.codePointAt(0);
    if (
      code === undefined
      || code <= 0x1f
      || code === 0x7f
      || (code >= 0x80 && code <= 0x9f)
    ) {
      return true;
    }
  }
  return false;
}

function isSafePathSegment(segment: string): boolean {
  if (segment.length === 0 || segment === '.' || segment === '..') {
    return false;
  }
  if (
    segment.includes('/')
    || segment.includes('\\')
    || segment.includes('..')
    || hasControlChars(segment)
  ) {
    return false;
  }
  return true;
}

function isAlreadyExistsError(err: unknown): boolean {
  if (typeof err === 'object' && err !== null) {
    const record = err as Record<string, unknown>;
    if (record.code === 'EEXIST' || record.errno === 20) {
      return true;
    }
  }
  if (err instanceof Error) {
    return err.message.includes('EEXIST') || err.message.includes('File exists');
  }
  return false;
}

function ensureDirectory(fs: OpenScadFsLike, dirPath: string): void {
  try {
    fs.stat(dirPath);
    return;
  } catch {
    // Directory does not exist yet; create it below.
  }
  try {
    fs.mkdir(dirPath);
  } catch (err) {
    if (!isAlreadyExistsError(err)) {
      throw err;
    }
  }
}

export interface RequiredScadLibraries {
  needsMcad: boolean;
  needsBosl2: boolean;
}

export interface OpenScadFsLike {
  mkdir(path: string): void;
  stat(path: string): unknown;
  writeFile(path: string, data: string | ArrayBufferView): void;
}

/**
 * Inspects OpenSCAD source for active `include <...>` / `use <...>` directives
 * referencing bundled `MCAD` or `BOSL2` modules, ignoring comments and string
 * literals.
 */
export function detectRequiredScadLibraries(scadCode: string): RequiredScadLibraries {
  const masked = maskCommentsAndStrings(scadCode);
  return {
    needsMcad: MCAD_DIRECTIVE_PATTERN.test(masked),
    needsBosl2: BOSL2_DIRECTIVE_PATTERN.test(masked),
  };
}

/**
 * Unpacks the bundled flat BOSL2 ZIP archive into a map of safe top-level
 * `.scad` filenames to UTF-8 file bytes. Rejects path-traversal entries and
 * verifies `std.scad` is present and non-empty.
 */
export function unpackBosl2Archive(zipBytes: Uint8Array): Map<string, Uint8Array> {
  if (zipBytes.byteLength === 0) {
    throw new Error('BOSL2 archive is empty.');
  }

  const entries = unzipSync(zipBytes);
  const files = new Map<string, Uint8Array>();

  for (const [entryName, bytes] of Object.entries(entries)) {
    if (!isSafePathSegment(entryName)) {
      throw new Error(`Unsafe entry path in BOSL2 archive: "${entryName}".`);
    }
    if (!entryName.endsWith('.scad')) {
      continue;
    }
    if (entryName === '.scad' || entryName.startsWith('.')) {
      throw new Error(`Invalid OpenSCAD module filename in BOSL2 archive: "${entryName}".`);
    }
    files.set(entryName, bytes);
  }

  const stdBytes = files.get('std.scad');
  if (stdBytes === undefined || stdBytes.byteLength === 0) {
    throw new Error('BOSL2 archive is missing a non-empty std.scad module.');
  }

  return files;
}

/**
 * Mounts a library's files into `/libraries/<libraryDir>/...` inside an
 * OpenSCAD Emscripten virtual filesystem, creating parent directories safely.
 */
export function mountScadLibraryFiles(
  fs: OpenScadFsLike,
  libraryDir: string,
  files: Map<string, Uint8Array>,
): void {
  if (!isSafePathSegment(libraryDir)) {
    throw new Error(`Invalid OpenSCAD library directory name: "${libraryDir}".`);
  }

  ensureDirectory(fs, '/libraries');
  const baseDir = `/libraries/${libraryDir}`;
  ensureDirectory(fs, baseDir);

  for (const [relativePath, bytes] of files) {
    if (
      relativePath.length === 0
      || relativePath.startsWith('/')
      || relativePath.endsWith('/')
      || relativePath.includes('\\')
      || hasControlChars(relativePath)
    ) {
      throw new Error(`Invalid library file path: "${relativePath}".`);
    }

    const segments = relativePath.split('/');
    for (const segment of segments) {
      if (!isSafePathSegment(segment)) {
        throw new Error(`Invalid library file path: "${relativePath}".`);
      }
    }

    let currentDir = baseDir;
    for (const [index, segment] of segments.entries()) {
      if (index === segments.length - 1) {
        break;
      }
      currentDir = `${currentDir}/${segment}`;
      ensureDirectory(fs, currentDir);
    }

    fs.writeFile(`${baseDir}/${relativePath}`, bytes);
  }
}
