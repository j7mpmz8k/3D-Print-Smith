// Multi-format 3D mesh exporter (STL, Wavefront OBJ, and binary glTF / GLB)
// built on bundled Three.js exporters. Zero React imports.

import * as THREE from 'three';
import { GLTFExporter } from 'three/examples/jsm/exporters/GLTFExporter.js';
import { OBJExporter } from 'three/examples/jsm/exporters/OBJExporter.js';
import { downloadStl } from './stlDownload';

const EXPORT_MESH_NAME = 'PrintSmithModel';
const EXPORT_COLOR_HEX = 0xc86414;
const OBJECT_URL_REVOKE_MS = 1000;

function assertNonEmptyGeometry(geometry: THREE.BufferGeometry): void {
  const positionAttr = geometry.getAttribute('position');
  if (positionAttr === undefined || positionAttr.count < 3) {
    throw new Error('Cannot export an empty 3D model.');
  }
}

function createExportMaterial(): THREE.MeshStandardMaterial {
  return new THREE.MeshStandardMaterial({
    color: EXPORT_COLOR_HEX,
    roughness: 0.45,
    metalness: 0.08,
  });
}

function buildDownloadFileName(baseFileName: string, extension: 'obj' | 'glb'): string {
  const trimmed = baseFileName.trim();
  const stripped = trimmed.replace(/\.(stl|obj|glb)$/i, '').trim();
  const stem = stripped.length > 0 ? stripped : 'model';
  return `${stem}.${extension}`;
}

function triggerBlobDownload(blob: Blob, fileName: string): void {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = fileName;
  link.style.display = 'none';
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);

  window.setTimeout(() => {
    URL.revokeObjectURL(url);
  }, OBJECT_URL_REVOKE_MS);
}

export type ExportFormat = 'stl' | 'obj' | 'glb';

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
      downloadStl(stlBytes, baseFileName);
      return;
    }
    case 'obj': {
      const objText = convertGeometryToObj(geometry);
      const blob = new Blob([objText], { type: 'text/plain;charset=utf-8' });
      triggerBlobDownload(blob, buildDownloadFileName(baseFileName, 'obj'));
      return;
    }
    case 'glb': {
      const glbBuffer = await convertGeometryToGlb(geometry);
      const blob = new Blob([glbBuffer], { type: 'model/gltf-binary' });
      triggerBlobDownload(blob, buildDownloadFileName(baseFileName, 'glb'));
      return;
    }
  }
}
