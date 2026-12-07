// Main-thread Three.js 3D mesh loader (.stl/.obj/.ply/.3mf/.glb/.gltf/.amf/.dae),
// glTF/GLB external dependency guard, and Object3D resource disposal.
// Zero React imports.

import * as THREE from 'three';
import { ThreeMFLoader } from 'three/examples/jsm/loaders/3MFLoader.js';
import { AMFLoader } from 'three/examples/jsm/loaders/AMFLoader.js';
import { ColladaLoader } from 'three/examples/jsm/loaders/ColladaLoader.js';
import { GLTFLoader, type GLTF } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { OBJLoader } from 'three/examples/jsm/loaders/OBJLoader.js';
import { PLYLoader } from 'three/examples/jsm/loaders/PLYLoader.js';
import { STLLoader } from 'three/examples/jsm/loaders/STLLoader.js';
import { MAX_RAW_INPUT_BYTES, readBinaryBuffer } from './cadStlBinary';
import { readUtf8Text } from './cadTextValidation';

const GLB_MAGIC = 0x46546c67;
const GLB_CHUNK_TYPE_JSON = 0x4e4f534a;

function disposeMaterial(material: THREE.Material): void {
  for (const value of Object.values(material)) {
    if (value instanceof THREE.Texture) {
      const image: unknown = value.image;
      if (typeof ImageBitmap !== 'undefined' && image instanceof ImageBitmap) {
        image.close();
      }
      value.dispose();
    }
  }
  material.dispose();
}

function checkGltfUriArray(
  container: Record<string, unknown>,
  key: string,
  description: string,
  formatLabel: string,
): void {
  if (!(key in container)) {
    return;
  }
  const entries = container[key];
  if (!Array.isArray(entries)) {
    return;
  }
  for (const entry of entries) {
    if (typeof entry === 'object' && entry !== null && 'uri' in entry) {
      const uri = (entry as { uri: unknown }).uri;
      if (typeof uri === 'string') {
        const normalized = uri.trim().toLowerCase();
        if (normalized.length > 0 && !normalized.startsWith('data:')) {
          throw new Error(
            `This ${formatLabel} file references an external ${description}. Export as a single-file .glb or embedded .gltf instead.`,
          );
        }
      }
    }
  }
}

function checkGltfExternalDependencies(gltfText: string, formatLabel: string): void {
  let parsed: unknown;
  try {
    parsed = JSON.parse(gltfText) as unknown;
  } catch {
    throw new Error(`${formatLabel} file is not valid JSON.`);
  }
  if (typeof parsed !== 'object' || parsed === null) {
    return;
  }
  const container = parsed as Record<string, unknown>;
  checkGltfUriArray(container, 'buffers', 'binary buffer', formatLabel);
  checkGltfUriArray(container, 'images', 'image texture', formatLabel);
}

function checkGlbExternalDependencies(buffer: ArrayBuffer): void {
  if (buffer.byteLength < 20) {
    throw new Error('GLB file is truncated or invalid.');
  }
  const view = new DataView(buffer);
  const magic = view.getUint32(0, true);
  if (magic !== GLB_MAGIC) {
    throw new Error('File does not have a valid GLB header.');
  }
  const chunkLength = view.getUint32(12, true);
  const chunkType = view.getUint32(16, true);
  if (chunkType !== GLB_CHUNK_TYPE_JSON || 20 + chunkLength > buffer.byteLength) {
    throw new Error('GLB file is missing a valid JSON chunk.');
  }
  let jsonText: string;
  try {
    jsonText = new TextDecoder('utf-8', { fatal: true }).decode(
      new Uint8Array(buffer, 20, chunkLength),
    );
  } catch {
    throw new Error('GLB JSON chunk is not valid UTF-8.');
  }
  checkGltfExternalDependencies(jsonText, '.glb');
}

function extractGltfScene(gltf: GLTF, formatLabel: string): THREE.Object3D {
  const scene: THREE.Object3D | undefined = gltf.scene;
  if (scene === undefined || scene === null) {
    if (Array.isArray(gltf.scenes)) {
      for (const extraScene of gltf.scenes) {
        disposeObject3D(extraScene);
      }
    }
    throw new Error(`${formatLabel} file contains no 3D scene.`);
  }
  if (Array.isArray(gltf.scenes)) {
    for (const extraScene of gltf.scenes) {
      if (extraScene !== scene) {
        disposeObject3D(extraScene);
      }
    }
  }
  return scene;
}

export function disposeObject3D(root: THREE.Object3D): void {
  root.traverse((child) => {
    if (
      child instanceof THREE.Mesh
      || child instanceof THREE.Line
      || child instanceof THREE.Points
    ) {
      if (child.geometry instanceof THREE.BufferGeometry) {
        child.geometry.dispose();
      }
      if (Array.isArray(child.material)) {
        for (const material of child.material) {
          if (material instanceof THREE.Material) {
            disposeMaterial(material);
          }
        }
      } else if (child.material instanceof THREE.Material) {
        disposeMaterial(child.material);
      }
    } else if (child instanceof THREE.Sprite) {
      disposeMaterial(child.material);
    }
  });
}

export async function parseMeshObject(
  file: File,
  sourceFormat: string,
  onProgress: (status: string) => void,
): Promise<THREE.Object3D> {
  switch (sourceFormat) {
    case 'stl': {
      onProgress('Parsing STL mesh...');
      const buffer = await readBinaryBuffer(file, 'STL file');
      const geometry = new STLLoader().parse(buffer);
      const group = new THREE.Group();
      group.add(new THREE.Mesh(geometry));
      return group;
    }
    case 'obj': {
      onProgress('Parsing OBJ mesh...');
      const text = await readUtf8Text(file, MAX_RAW_INPUT_BYTES, 'OBJ file');
      return new OBJLoader().parse(text);
    }
    case 'ply': {
      onProgress('Parsing PLY mesh...');
      const buffer = await readBinaryBuffer(file, 'PLY file');
      const geometry = new PLYLoader().parse(buffer);
      if (geometry.index === null || geometry.index.count < 3) {
        geometry.dispose();
        throw new Error(
          'PLY file contains no triangle faces (point clouds cannot be imported as 3D meshes).',
        );
      }
      const group = new THREE.Group();
      group.add(new THREE.Mesh(geometry));
      return group;
    }
    case 'glb': {
      onProgress('Parsing GLB model...');
      const buffer = await readBinaryBuffer(file, 'GLB file');
      checkGlbExternalDependencies(buffer);
      const gltf = await new GLTFLoader().parseAsync(buffer, '');
      return extractGltfScene(gltf, 'GLB');
    }
    case 'gltf': {
      onProgress('Parsing glTF model...');
      const text = await readUtf8Text(file, MAX_RAW_INPUT_BYTES, 'glTF file');
      checkGltfExternalDependencies(text, '.gltf');
      const gltf = await new GLTFLoader().parseAsync(text, '');
      return extractGltfScene(gltf, 'glTF');
    }
    case '3mf': {
      onProgress('Parsing 3MF model...');
      const buffer = await readBinaryBuffer(file, '3MF file');
      return new ThreeMFLoader().parse(buffer);
    }
    case 'amf': {
      onProgress('Parsing AMF model...');
      const buffer = await readBinaryBuffer(file, 'AMF file');
      return new AMFLoader().parse(buffer);
    }
    case 'dae': {
      onProgress('Parsing Collada DAE model...');
      const text = await readUtf8Text(file, MAX_RAW_INPUT_BYTES, 'Collada file');
      const collada = new ColladaLoader().parse(text, '');
      const scene: THREE.Object3D | undefined = collada.scene;
      if (scene === undefined || scene === null) {
        throw new Error('Collada DAE file contains no 3D scene.');
      }
      return scene;
    }
    default:
      throw new Error(`Unsupported mesh format: .${sourceFormat}`);
  }
}
