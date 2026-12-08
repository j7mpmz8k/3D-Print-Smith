// Pure TypeScript standalone 3D PNG thumbnail renderer for binary STL assets.
// Renders a single 160x120 isometric terracotta studio shot offscreen and
// immediately releases the geometry, material, and WebGL context.
// Zero React imports.

import * as THREE from 'three';
import { parseAndCenterStl } from './laserUtils';

const THUMBNAIL_WIDTH = 160;
const THUMBNAIL_HEIGHT = 120;
const STUDIO_BACKGROUND_HEX = 0xfaf8f5;
const MESH_TERRACOTTA_HEX = 0xb45309;
const CAMERA_FOV_DEGREES = 38;
const CAMERA_PADDING_FACTOR = 1.18;

async function toExactArrayBuffer(input: ArrayBuffer | Blob): Promise<ArrayBuffer> {
  const raw = input instanceof Blob ? await input.arrayBuffer() : input;
  const copy = new Uint8Array(raw.byteLength);
  copy.set(new Uint8Array(raw));
  return copy.buffer;
}

function canvasToPngBlob(canvas: HTMLCanvasElement): Promise<Blob | null> {
  return new Promise<Blob | null>((resolve) => {
    try {
      canvas.toBlob((blob) => {
        resolve(blob);
      }, 'image/png');
    } catch {
      resolve(null);
    }
  });
}

function renderGeometryThumbnailPng(geometry: THREE.BufferGeometry): Promise<Blob | null> {
  if (typeof document === 'undefined') {
    return Promise.resolve(null);
  }

  let material: THREE.MeshStandardMaterial | null = null;
  let renderer: THREE.WebGLRenderer | null = null;

  const run = async (): Promise<Blob | null> => {
    const canvas = document.createElement('canvas');
    canvas.width = THUMBNAIL_WIDTH;
    canvas.height = THUMBNAIL_HEIGHT;

    renderer = new THREE.WebGLRenderer({
      canvas,
      antialias: true,
      alpha: false,
      preserveDrawingBuffer: true,
      powerPreference: 'low-power',
    });
    renderer.setPixelRatio(1);
    renderer.setSize(THUMBNAIL_WIDTH, THUMBNAIL_HEIGHT, false);

    const scene = new THREE.Scene();
    scene.background = new THREE.Color(STUDIO_BACKGROUND_HEX);

    material = new THREE.MeshStandardMaterial({
      color: MESH_TERRACOTTA_HEX,
      roughness: 0.48,
      metalness: 0.08,
      side: THREE.DoubleSide,
    });

    const mesh = new THREE.Mesh(geometry, material);
    mesh.rotation.x = -Math.PI / 2;
    mesh.updateMatrixWorld(true);
    scene.add(mesh);

    const bounds = new THREE.Box3().setFromObject(mesh);
    if (bounds.isEmpty()) {
      return null;
    }
    const sphere = new THREE.Sphere();
    bounds.getBoundingSphere(sphere);
    if (!Number.isFinite(sphere.radius) || sphere.radius <= 0) {
      return null;
    }

    const aspect = THUMBNAIL_WIDTH / THUMBNAIL_HEIGHT;
    const vFovRad = THREE.MathUtils.degToRad(CAMERA_FOV_DEGREES);
    const hFovRad = 2 * Math.atan(Math.tan(vFovRad / 2) * aspect);
    const limitingHalfFov = Math.min(vFovRad, hFovRad) / 2;
    const distance = (sphere.radius / Math.sin(limitingHalfFov)) * CAMERA_PADDING_FACTOR;

    const camera = new THREE.PerspectiveCamera(
      CAMERA_FOV_DEGREES,
      aspect,
      Math.max(0.01, distance - sphere.radius * 3),
      distance + sphere.radius * 4,
    );
    const isoDirection = new THREE.Vector3(0.8, 0.6, 0.85).normalize();
    camera.position.copy(sphere.center).addScaledVector(isoDirection, distance);
    camera.lookAt(sphere.center);
    camera.updateProjectionMatrix();

    const ambientLight = new THREE.AmbientLight(0xffffff, 0.72);
    scene.add(ambientLight);

    const keyLight = new THREE.DirectionalLight(0xffffff, 1.05);
    keyLight.position.set(
      sphere.center.x + distance * 1.2,
      sphere.center.y + distance * 1.8,
      sphere.center.z + distance * 1.4,
    );
    scene.add(keyLight);

    const fillLight = new THREE.DirectionalLight(0xffffff, 0.45);
    fillLight.position.set(
      sphere.center.x - distance,
      sphere.center.y + distance * 0.8,
      sphere.center.z - distance * 1.2,
    );
    scene.add(fillLight);

    renderer.render(scene, camera);
    return await canvasToPngBlob(canvas);
  };

  return run()
    .catch(() => null)
    .finally(() => {
      if (material !== null) {
        material.dispose();
      }
      if (renderer !== null) {
        renderer.dispose();
        renderer.forceContextLoss();
      }
    });
}

/**
 * Renders a standalone 160x120 studio PNG thumbnail from a binary STL payload.
 * Returns null if WebGL is unavailable or the mesh cannot be rendered so CAD
 * uploads never fail because of thumbnail capture.
 */
export async function renderStlThumbnailPng(stlInput: ArrayBuffer | Blob): Promise<Blob | null> {
  if (typeof document === 'undefined') {
    return null;
  }

  let geometry: THREE.BufferGeometry | null = null;
  try {
    const buffer = await toExactArrayBuffer(stlInput);
    const parsed = parseAndCenterStl(buffer);
    geometry = parsed.geometry;
    return await renderGeometryThumbnailPng(geometry);
  } catch {
    return null;
  } finally {
    if (geometry !== null) {
      geometry.dispose();
    }
  }
}
