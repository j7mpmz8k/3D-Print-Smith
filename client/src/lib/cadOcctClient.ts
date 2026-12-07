// Lazy Web Worker client for OCCT B-Rep (.step/.stp/.iges/.igs/.brep)
// triangulation with immediate worker termination after job settlement.
// Zero React imports.

import * as THREE from 'three';
import type {
  OcctBrepFormat,
  OcctPackedMesh,
  OcctWorkerRequest,
  OcctWorkerResponse,
} from '../workers/occtImportWorker';

interface ActiveOcctJob {
  id: number;
  timeoutId: ReturnType<typeof setTimeout>;
  resolve: (meshes: OcctPackedMesh[]) => void;
  reject: (error: Error) => void;
}

const OCCT_TIMEOUT_MS = 90000;

let occtWorker: Worker | null = null;
let nextOcctRequestId = 0;
let activeOcctJob: ActiveOcctJob | null = null;

function ensureOcctWorker(): Worker {
  if (occtWorker !== null) {
    return occtWorker;
  }

  const worker = new Worker(new URL('../workers/occtImportWorker.ts', import.meta.url), {
    type: 'module',
  });

  worker.onmessage = (event: MessageEvent<OcctWorkerResponse>) => {
    const response = event.data;
    if (activeOcctJob === null || activeOcctJob.id !== response.id) {
      return;
    }
    const job = activeOcctJob;
    activeOcctJob = null;
    clearTimeout(job.timeoutId);
    if (occtWorker === worker) {
      occtWorker.terminate();
      occtWorker = null;
    } else {
      worker.terminate();
    }
    if (response.ok) {
      job.resolve(response.meshes);
    } else {
      job.reject(new Error(response.error));
    }
  };

  worker.onerror = (event: ErrorEvent) => {
    const message =
      event.message.length > 0 ? event.message : 'CAD triangulation worker failed unexpectedly.';
    terminateOcctWorker(message);
  };

  occtWorker = worker;
  return worker;
}

export function terminateOcctWorker(errorMessage: string): void {
  if (occtWorker !== null) {
    occtWorker.terminate();
    occtWorker = null;
  }
  if (activeOcctJob !== null) {
    const job = activeOcctJob;
    activeOcctJob = null;
    clearTimeout(job.timeoutId);
    job.reject(new Error(errorMessage));
  }
}

export function triangulateBrepInWorker(
  format: OcctBrepFormat,
  buffer: ArrayBuffer,
): Promise<OcctPackedMesh[]> {
  if (activeOcctJob !== null) {
    terminateOcctWorker('CAD conversion was superseded by a newer file.');
  }

  const worker = ensureOcctWorker();
  nextOcctRequestId += 1;
  const id = nextOcctRequestId;

  return new Promise<OcctPackedMesh[]>((resolve, reject) => {
    const timeoutId = setTimeout(() => {
      if (activeOcctJob !== null && activeOcctJob.id === id) {
        terminateOcctWorker('CAD triangulation timed out after 90 seconds.');
      }
    }, OCCT_TIMEOUT_MS);

    activeOcctJob = { id, timeoutId, resolve, reject };
    const request: OcctWorkerRequest = { id, format, buffer };
    worker.postMessage(request, [buffer]);
  });
}

export function buildGroupFromOcctMeshes(meshes: OcctPackedMesh[]): THREE.Group {
  const group = new THREE.Group();
  for (const meshData of meshes) {
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.BufferAttribute(meshData.positions, 3));
    if (meshData.indices !== null) {
      geometry.setIndex(new THREE.BufferAttribute(meshData.indices, 1));
    }
    group.add(new THREE.Mesh(geometry));
  }
  return group;
}

export function mapBrepFormat(sourceFormat: string): OcctBrepFormat | null {
  switch (sourceFormat) {
    case 'step':
    case 'stp':
      return 'step';
    case 'iges':
    case 'igs':
      return 'iges';
    case 'brep':
      return 'brep';
    default:
      return null;
  }
}
