// Pure TypeScript client-side CAD converter and OpenSCAD template generator.
// Public facade backed by cadStlBinary, cadOcctClient, cadMeshLoader, and
// cadTextValidation. Normalizes B-Rep (.step/.stp/.iges/.igs/.brep) via lazy
// occtImportWorker and 3D meshes (.stl/.obj/.ply/.3mf/.glb/.gltf/.amf/.dae)
// via Three.js loaders into canonical binary STL, while validating native
// OpenSCAD formats (.scad/.svg/.dxf/.off). Zero React imports.

import type * as THREE from 'three';
import type { CadStoredFormat } from '../api/cadAssetsApi';
import { disposeObject3D, parseMeshObject } from './cadMeshLoader';
import {
  buildGroupFromOcctMeshes,
  mapBrepFormat,
  terminateOcctWorker,
  triangulateBrepInWorker,
} from './cadOcctClient';
import {
  MAX_ASSET_BYTES,
  applyTransformAndExportStl,
  buildStlAssetResult,
  readBinaryBuffer,
  type AssetConversionResult,
  type CadImportTransform,
} from './cadStlBinary';
import {
  readUtf8Text,
  validateAndInspectOffText,
  validateDxfText,
  validateSvgText,
} from './cadTextValidation';

interface ScadConversionResult {
  kind: 'scad';
  originalFilename: string;
  sourceFormat: 'scad';
  scadCode: string;
}

interface CachedParsedMesh {
  file: File;
  sourceFormat: string;
  object: THREE.Object3D;
}

interface CadScadAssetInput {
  filename: string;
  originalFilename: string;
  storedFormat: CadStoredFormat;
}

interface CadScadOptions {
  extrudeHeightMm: number;
  svgDpi: number;
  center2d: boolean;
}

const MAX_SCAD_BYTES = 1 * 1024 * 1024;
const MAX_CAD_ASSET_ID = 2147483647;
const ALLOWED_CAD_FILENAME_PATTERN = /^cad_([1-9]\d*)\.(stl|svg|dxf|off)$/;

const SUPPORTED_FORMATS = new Set<string>([
  'scad', 'stl', 'obj', 'ply', '3mf', 'glb', 'gltf', 'amf', 'dae',
  'off', 'svg', 'dxf', 'step', 'stp', 'iges', 'igs', 'brep',
]);

const MESH_OR_BREP_FORMATS = new Set<string>([
  'stl', 'obj', 'ply', '3mf', 'glb', 'gltf', 'amf', 'dae',
  'step', 'stp', 'iges', 'igs', 'brep',
]);

const CAD_2D_FORMATS = new Set<string>(['svg', 'dxf']);

let cachedParsedMesh: CachedParsedMesh | null = null;

function formatScadNumber(value: number): string {
  return Number(value.toFixed(4)).toString();
}

function formatDimensionValue(mm: number): string {
  if (Math.abs(mm) < 1 && mm !== 0) {
    return Number(mm.toFixed(2)).toString();
  }
  return Number(mm.toFixed(1)).toString();
}

function sanitizeScadComment(text: string): string {
  const normalized = text.replace(/[\r\n]+/g, ' ');
  let clean = '';
  for (const char of normalized) {
    const code = char.charCodeAt(0);
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) {
      continue;
    }
    clean += char;
  }
  return clean.trim();
}

function clearCachedParsedMesh(): void {
  if (cachedParsedMesh !== null) {
    disposeObject3D(cachedParsedMesh.object);
    cachedParsedMesh = null;
  }
}

function build2dAssetResult(
  originalFilename: string,
  format: 'svg' | 'dxf',
  text: string,
  mimeType: string,
): AssetConversionResult {
  return {
    kind: 'asset',
    originalFilename,
    sourceFormat: format,
    storedFormat: format,
    blob: new Blob([text], { type: mimeType }),
    uploadFilename: originalFilename,
    triangleCount: 0,
    sizeX: 0,
    sizeY: 0,
    sizeZ: 0,
    bboxMin: [0, 0, 0],
    bboxMax: [0, 0, 0],
    supportsTransform: false,
    canDownloadStl: false,
  };
}

function validatePositiveScadParam(value: number, name: string): string {
  if (!Number.isFinite(value) || value <= 0) {
    throw new Error(`${name} must be a positive number.`);
  }
  const formatted = formatScadNumber(value);
  if (Number(formatted) <= 0) {
    throw new Error(`${name} must be a positive number.`);
  }
  return formatted;
}

export const CAD_FILE_ACCEPT =
  '.scad,.stl,.obj,.ply,.3mf,.glb,.gltf,.amf,.dae,.off,.svg,.dxf,.step,.stp,.iges,.igs,.brep';

export type { CadImportTransform };

export type CadConversionResult = ScadConversionResult | AssetConversionResult;

export function hasCadDimensions(sizeX: number, sizeY: number, sizeZ: number): boolean {
  return sizeX > 0 || sizeY > 0 || sizeZ > 0;
}

export function formatCadDimensions(sizeX: number, sizeY: number, sizeZ: number): string {
  return `${formatDimensionValue(sizeX)} × ${formatDimensionValue(sizeY)} × ${formatDimensionValue(sizeZ)} mm`;
}

export function formatCadConversionBadge(sourceFormat: string, storedFormat: string): string {
  const src = sourceFormat.trim().toUpperCase();
  const dst = storedFormat.trim().toUpperCase();
  if (src === dst) {
    return dst;
  }
  return `${src} → ${dst}`;
}

/**
 * Cancels any active B-Rep worker job, terminates the OCCT Web Worker to free
 * WASM memory, and disposes any cached parsed mesh.
 */
export function cancelCadConversion(): void {
  clearCachedParsedMesh();
  terminateOcctWorker('CAD conversion cancelled.');
}

/**
 * Extracts and validates the lowercase CAD file extension from a filename.
 */
export function detectCadFormat(filename: string): string {
  const trimmed = filename.trim();
  const lastDot = trimmed.lastIndexOf('.');
  if (lastDot <= 0 || lastDot === trimmed.length - 1) {
    throw new Error('File must have a supported CAD extension (e.g. .stl, .step, .obj, .svg).');
  }
  const extension = trimmed.slice(lastDot + 1).toLowerCase();
  if (!SUPPORTED_FORMATS.has(extension)) {
    throw new Error(
      `Unsupported CAD format ".${extension}". Supported formats: ${CAD_FILE_ACCEPT.replace(/,/g, ', ')}.`,
    );
  }
  return extension;
}

export function isMeshOrBrepFormat(sourceFormat: string): boolean {
  return MESH_OR_BREP_FORMATS.has(sourceFormat.trim().toLowerCase());
}

export function is2dCadFormat(sourceFormat: string): boolean {
  return CAD_2D_FORMATS.has(sourceFormat.trim().toLowerCase());
}

/**
 * Converts a user-selected CAD, 3D mesh, 2D vector, or OpenSCAD file in the
 * browser. B-Rep and 3D mesh formats are transformed and normalized to binary
 * STL (caching the parsed geometry per File so transform toggles skip
 * re-parsing/re-triangulation); .scad is returned as UTF-8 source;
 * .svg/.dxf/.off are validated as native OpenSCAD assets.
 */
export async function convertCadFile(
  file: File,
  transform: CadImportTransform,
  onProgress: (status: string) => void,
): Promise<CadConversionResult> {
  const originalFilename = file.name.trim();
  const sourceFormat = detectCadFormat(originalFilename);
  if (file.size === 0) {
    throw new Error('Selected CAD file is empty.');
  }

  if (sourceFormat === 'scad') {
    onProgress('Reading OpenSCAD source...');
    const scadCode = await readUtf8Text(file, MAX_SCAD_BYTES, 'OpenSCAD file');
    if (scadCode.trim().length === 0) {
      throw new Error('OpenSCAD file is empty.');
    }
    return {
      kind: 'scad',
      originalFilename,
      sourceFormat: 'scad',
      scadCode,
    };
  }

  if (isMeshOrBrepFormat(sourceFormat)) {
    if (
      cachedParsedMesh !== null &&
      cachedParsedMesh.file === file &&
      cachedParsedMesh.sourceFormat === sourceFormat
    ) {
      onProgress('Updating mesh transform...');
      const { buffer, metrics } = applyTransformAndExportStl(cachedParsedMesh.object, transform);
      return buildStlAssetResult(originalFilename, sourceFormat, buffer, metrics);
    }

    clearCachedParsedMesh();
    const brepFormat = mapBrepFormat(sourceFormat);
    let parsedObject: THREE.Object3D;
    if (brepFormat !== null) {
      onProgress(`Triangulating ${sourceFormat.toUpperCase()} geometry in browser...`);
      const rawBuffer = await readBinaryBuffer(file, `${sourceFormat.toUpperCase()} file`);
      const occtMeshes = await triangulateBrepInWorker(brepFormat, rawBuffer);
      parsedObject = buildGroupFromOcctMeshes(occtMeshes);
    } else {
      parsedObject = await parseMeshObject(file, sourceFormat, onProgress);
    }

    try {
      onProgress('Normalizing mesh to binary STL...');
      const { buffer, metrics } = applyTransformAndExportStl(parsedObject, transform);
      cachedParsedMesh = { file, sourceFormat, object: parsedObject };
      return buildStlAssetResult(originalFilename, sourceFormat, buffer, metrics);
    } catch (caught) {
      disposeObject3D(parsedObject);
      throw caught;
    }
  }

  if (sourceFormat === 'svg') {
    onProgress('Validating SVG vector...');
    const svgText = await readUtf8Text(file, MAX_ASSET_BYTES, 'SVG file');
    validateSvgText(svgText);
    return build2dAssetResult(originalFilename, 'svg', svgText, 'image/svg+xml');
  }

  if (sourceFormat === 'dxf') {
    onProgress('Validating DXF drawing...');
    const dxfText = await readUtf8Text(file, MAX_ASSET_BYTES, 'DXF file');
    validateDxfText(dxfText);
    return build2dAssetResult(originalFilename, 'dxf', dxfText, 'application/dxf');
  }

  onProgress('Validating OFF mesh...');
  const offText = await readUtf8Text(file, MAX_ASSET_BYTES, 'OFF file');
  const metrics = validateAndInspectOffText(offText);
  return {
    kind: 'asset',
    originalFilename,
    sourceFormat: 'off',
    storedFormat: 'off',
    blob: new Blob([offText], { type: 'text/plain' }),
    uploadFilename: originalFilename,
    triangleCount: metrics.triangleCount,
    sizeX: metrics.sizeX,
    sizeY: metrics.sizeY,
    sizeZ: metrics.sizeZ,
    bboxMin: metrics.bboxMin,
    bboxMax: metrics.bboxMax,
    supportsTransform: false,
    canDownloadStl: false,
  };
}

/**
 * Generates clean, editable starter OpenSCAD code referencing an uploaded
 * `cad_<id>.<ext>` asset.
 */
export function generateCadImportScad(
  asset: CadScadAssetInput,
  options: CadScadOptions,
): string {
  const filenameMatch = ALLOWED_CAD_FILENAME_PATTERN.exec(asset.filename);
  if (filenameMatch === null) {
    throw new Error(`Invalid CAD asset filename: ${asset.filename}`);
  }
  const cadAssetId = Number(filenameMatch[1]);
  if (!Number.isSafeInteger(cadAssetId) || cadAssetId < 1 || cadAssetId > MAX_CAD_ASSET_ID) {
    throw new Error(`CAD asset ID is out of range: ${asset.filename}`);
  }
  if (!asset.filename.endsWith(`.${asset.storedFormat}`)) {
    throw new Error(
      `CAD asset filename "${asset.filename}" does not match storedFormat "${asset.storedFormat}".`,
    );
  }

  const safeOriginalName = sanitizeScadComment(asset.originalFilename);
  const label = safeOriginalName.length > 0 ? safeOriginalName : asset.filename;

  switch (asset.storedFormat) {
    case 'stl':
    case 'off': {
      const lines = [
        `// Imported CAD model: ${label}`,
        'scale_factor = 1.0;',
        '',
        'scale([scale_factor, scale_factor, scale_factor])',
        `  import("${asset.filename}");`,
      ];
      return `${lines.join('\n')}\n`;
    }
    case 'svg': {
      const extrudeHeight = validatePositiveScadParam(options.extrudeHeightMm, 'extrudeHeightMm');
      const svgDpi = validatePositiveScadParam(options.svgDpi, 'svgDpi');
      const centerLiteral = options.center2d ? 'true' : 'false';
      const lines = [
        `// Imported SVG vector: ${label}`,
        `extrude_height = ${extrudeHeight};`,
        `svg_dpi = ${svgDpi};`,
        '',
        'linear_extrude(height = extrude_height)',
        `  import("${asset.filename}", dpi = svg_dpi, center = ${centerLiteral});`,
      ];
      return `${lines.join('\n')}\n`;
    }
    case 'dxf': {
      const extrudeHeight = validatePositiveScadParam(options.extrudeHeightMm, 'extrudeHeightMm');
      const centerLiteral = options.center2d ? 'true' : 'false';
      const lines = [
        `// Imported DXF drawing: ${label}`,
        `extrude_height = ${extrudeHeight};`,
        '',
        'linear_extrude(height = extrude_height)',
        `  import("${asset.filename}", center = ${centerLiteral});`,
      ];
      return `${lines.join('\n')}\n`;
    }
  }
}
