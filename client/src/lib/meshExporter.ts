// Multi-format 3D mesh exporter (STL, Wavefront OBJ, binary glTF / GLB, and
// 3MF) built on bundled Three.js exporters and fflate. Zero React imports.

import * as THREE from 'three';
import { GLTFExporter } from 'three/examples/jsm/exporters/GLTFExporter.js';
import { OBJExporter } from 'three/examples/jsm/exporters/OBJExporter.js';
import { strToU8, zipSync } from 'three/examples/jsm/libs/fflate.module.js';
import {
  downloadStl,
  normalizeExportFileName,
  triggerBlobDownload,
} from './stlDownload';

const EXPORT_MESH_NAME = 'PrintSmithModel';
const EXPORT_COLOR_HEX = 0xc86414;
const THREE_MF_ZERO_EPSILON = 1e-9;

const THREE_MF_CONTENT_TYPES_XML = [
  '<?xml version="1.0" encoding="UTF-8"?>',
  '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">',
  '  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>',
  '  <Default Extension="model" ContentType="application/vnd.ms-package.3dmanufacturing-3dmodel+xml"/>',
  '</Types>',
].join('\n');

const THREE_MF_RELS_XML = [
  '<?xml version="1.0" encoding="UTF-8"?>',
  '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">',
  '  <Relationship Target="/3D/3dmodel.model" Id="rel0" Type="http://schemas.microsoft.com/3dmanufacturing/2013/01/3dmodel"/>',
  '</Relationships>',
].join('\n');

function assertFiniteVertex(
  positionAttr: THREE.BufferAttribute | THREE.InterleavedBufferAttribute,
  vertexIndex: number,
): void {
  if (
    !Number.isFinite(positionAttr.getX(vertexIndex))
    || !Number.isFinite(positionAttr.getY(vertexIndex))
    || !Number.isFinite(positionAttr.getZ(vertexIndex))
  ) {
    throw new Error('Cannot export a 3D model with non-finite vertex coordinates.');
  }
}

function assertNonEmptyGeometry(geometry: THREE.BufferGeometry): void {
  const positionAttr = geometry.getAttribute('position');
  if (positionAttr === undefined || positionAttr.count < 3) {
    throw new Error('Cannot export an empty 3D model.');
  }

  const indexAttr = geometry.getIndex();
  const vertexCount = positionAttr.count;
  const triangleCount =
    indexAttr !== null ? Math.floor(indexAttr.count / 3) : Math.floor(vertexCount / 3);
  if (triangleCount < 1) {
    throw new Error('Cannot export an empty 3D model with zero triangles.');
  }

  let triIndex = 0;
  while (triIndex < triangleCount) {
    const base = triIndex * 3;
    const i0 = indexAttr !== null ? indexAttr.getX(base) : base;
    const i1 = indexAttr !== null ? indexAttr.getX(base + 1) : base + 1;
    const i2 = indexAttr !== null ? indexAttr.getX(base + 2) : base + 2;

    if (
      !Number.isInteger(i0)
      || i0 < 0
      || i0 >= vertexCount
      || !Number.isInteger(i1)
      || i1 < 0
      || i1 >= vertexCount
      || !Number.isInteger(i2)
      || i2 < 0
      || i2 >= vertexCount
    ) {
      throw new Error('Cannot export a 3D model with invalid triangle vertex indices.');
    }

    assertFiniteVertex(positionAttr, i0);
    assertFiniteVertex(positionAttr, i1);
    assertFiniteVertex(positionAttr, i2);
    triIndex += 1;
  }
}

function createExportMaterial(): THREE.MeshStandardMaterial {
  return new THREE.MeshStandardMaterial({
    color: EXPORT_COLOR_HEX,
    roughness: 0.45,
    metalness: 0.08,
  });
}

function formatThreeMfCoord(value: number): string {
  if (Math.abs(value) < THREE_MF_ZERO_EPSILON) {
    return '0';
  }
  if (Math.abs(value) >= 1e15) {
    return value.toString();
  }
  return Number(value.toFixed(6)).toString();
}

function registerFormattedThreeMfVertex(
  vertexMap: Map<string, number>,
  vertexLines: string[],
  sx: string,
  sy: string,
  sz: string,
  key: string,
): number {
  const existing = vertexMap.get(key);
  if (existing !== undefined) {
    return existing;
  }
  const index = vertexLines.length;
  vertexMap.set(key, index);
  vertexLines.push(`          <vertex x="${sx}" y="${sy}" z="${sz}"/>`);
  return index;
}

function buildThreeMfModelXml(geometry: THREE.BufferGeometry): string {
  const positionAttr = geometry.getAttribute('position');
  const indexAttr = geometry.getIndex();
  const triangleCount =
    indexAttr !== null ? Math.floor(indexAttr.count / 3) : Math.floor(positionAttr.count / 3);

  const vertexMap = new Map<string, number>();
  const vertexLines: string[] = [];
  const triangleLines: string[] = [];

  let triIndex = 0;
  while (triIndex < triangleCount) {
    const base = triIndex * 3;
    const i0 = indexAttr !== null ? indexAttr.getX(base) : base;
    const i1 = indexAttr !== null ? indexAttr.getX(base + 1) : base + 1;
    const i2 = indexAttr !== null ? indexAttr.getX(base + 2) : base + 2;

    const sx0 = formatThreeMfCoord(positionAttr.getX(i0));
    const sy0 = formatThreeMfCoord(positionAttr.getY(i0));
    const sz0 = formatThreeMfCoord(positionAttr.getZ(i0));
    const key0 = `${sx0},${sy0},${sz0}`;

    const sx1 = formatThreeMfCoord(positionAttr.getX(i1));
    const sy1 = formatThreeMfCoord(positionAttr.getY(i1));
    const sz1 = formatThreeMfCoord(positionAttr.getZ(i1));
    const key1 = `${sx1},${sy1},${sz1}`;

    const sx2 = formatThreeMfCoord(positionAttr.getX(i2));
    const sy2 = formatThreeMfCoord(positionAttr.getY(i2));
    const sz2 = formatThreeMfCoord(positionAttr.getZ(i2));
    const key2 = `${sx2},${sy2},${sz2}`;

    if (key0 !== key1 && key1 !== key2 && key2 !== key0) {
      const v0 = registerFormattedThreeMfVertex(vertexMap, vertexLines, sx0, sy0, sz0, key0);
      const v1 = registerFormattedThreeMfVertex(vertexMap, vertexLines, sx1, sy1, sz1, key1);
      const v2 = registerFormattedThreeMfVertex(vertexMap, vertexLines, sx2, sy2, sz2, key2);
      triangleLines.push(`          <triangle v1="${v0}" v2="${v1}" v3="${v2}"/>`);
    }

    triIndex += 1;
  }

  if (triangleLines.length < 1) {
    throw new Error('Cannot export a 3D model with zero non-degenerate triangles.');
  }

  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<model unit="millimeter" xml:lang="en-US" xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02">',
    '  <resources>',
    `    <object id="1" type="model" name="${EXPORT_MESH_NAME}">`,
    '      <mesh>',
    '        <vertices>',
    ...vertexLines,
    '        </vertices>',
    '        <triangles>',
    ...triangleLines,
    '        </triangles>',
    '      </mesh>',
    '    </object>',
    '  </resources>',
    '  <build>',
    '    <item objectid="1"/>',
    '  </build>',
    '</model>',
  ].join('\n');
}

export type ExportFormat = 'stl' | 'obj' | 'glb' | '3mf';

/**
 * Serializes a Three.js BufferGeometry into a standards-compliant .3mf ZIP
 * archive (millimeter units) with deduplicated vertices.
 */
export function convertGeometryTo3mf(geometry: THREE.BufferGeometry): Uint8Array {
  assertNonEmptyGeometry(geometry);
  const modelXml = buildThreeMfModelXml(geometry);
  return zipSync(
    {
      '[Content_Types].xml': strToU8(THREE_MF_CONTENT_TYPES_XML),
      '_rels/.rels': strToU8(THREE_MF_RELS_XML),
      '3D/3dmodel.model': strToU8(modelXml),
    },
    { level: 6 },
  );
}

/**
 * Serializes a Three.js BufferGeometry into Wavefront OBJ text.
 */
export function convertGeometryToObj(geometry: THREE.BufferGeometry): string {
  assertNonEmptyGeometry(geometry);
  const material = createExportMaterial();
  const mesh = new THREE.Mesh(geometry, material);
  mesh.name = EXPORT_MESH_NAME;
  try {
    const exporter = new OBJExporter();
    const objText = exporter.parse(mesh);
    if (objText.trim().length === 0) {
      throw new Error('OBJ export produced empty output.');
    }
    return objText;
  } finally {
    material.dispose();
  }
}

/**
 * Serializes a Three.js BufferGeometry into a binary glTF 2.0 (.glb) buffer.
 */
export async function convertGeometryToGlb(
  geometry: THREE.BufferGeometry,
): Promise<ArrayBuffer> {
  assertNonEmptyGeometry(geometry);
  const material = createExportMaterial();
  const mesh = new THREE.Mesh(geometry, material);
  mesh.name = EXPORT_MESH_NAME;
  try {
    const exporter = new GLTFExporter();
    const result = await exporter.parseAsync(mesh, { binary: true });
    if (!(result instanceof ArrayBuffer) || result.byteLength < 12) {
      throw new Error('GLB export did not produce binary glTF data.');
    }
    return result;
  } finally {
    material.dispose();
  }
}

/**
 * Exports and triggers a browser file download in the requested 3D format.
 */
export async function exportModelFile(
  stlBytes: ArrayBuffer,
  geometry: THREE.BufferGeometry,
  baseFileName: string,
  format: ExportFormat,
): Promise<void> {
  switch (format) {
    case 'stl': {
      downloadStl(stlBytes, normalizeExportFileName(baseFileName, 'stl'));
      return;
    }
    case 'obj': {
      const objText = convertGeometryToObj(geometry);
      const blob = new Blob([objText], { type: 'text/plain;charset=utf-8' });
      triggerBlobDownload(blob, normalizeExportFileName(baseFileName, 'obj'));
      return;
    }
    case 'glb': {
      const glbBuffer = await convertGeometryToGlb(geometry);
      const blob = new Blob([glbBuffer], { type: 'model/gltf-binary' });
      triggerBlobDownload(blob, normalizeExportFileName(baseFileName, 'glb'));
      return;
    }
    case '3mf': {
      const threeMfBytes = convertGeometryTo3mf(geometry);
      const exactCopy = new Uint8Array(threeMfBytes.byteLength);
      exactCopy.set(threeMfBytes);
      const blob = new Blob([exactCopy.buffer], { type: 'model/3mf' });
      triggerBlobDownload(blob, normalizeExportFileName(baseFileName, '3mf'));
      return;
    }
  }
}
