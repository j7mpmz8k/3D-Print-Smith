import occtimportjs from 'occt-import-js';
import type { OcctImportParams, OcctImportResult, OcctModule } from 'occt-import-js';
import occtWasmUrl from 'occt-import-js/dist/occt-import-js.wasm?url';

interface WorkerScope {
  onmessage: ((event: MessageEvent<OcctWorkerRequest>) => void) | null;
  postMessage: (message: OcctWorkerResponse, transfer: Transferable[]) => void;
}

const OCCT_TRIANGULATION_PARAMS: OcctImportParams = {
  linearUnit: 'millimeter',
  linearDeflectionType: 'bounding_box_ratio',
  linearDeflection: 0.001,
  angularDeflection: 0.5,
};

let cachedModulePromise: Promise<OcctModule> | null = null;

function loadOcctModule(): Promise<OcctModule> {
  if (cachedModulePromise === null) {
    cachedModulePromise = occtimportjs({
      locateFile: (path: string) => {
        if (path.endsWith('.wasm')) {
          return occtWasmUrl;
        }
        return path;
      },
    }).catch((err: unknown) => {
      cachedModulePromise = null;
      throw err;
    });
  }
  return cachedModulePromise;
}

function readBrepFormat(
  occt: OcctModule,
  format: OcctBrepFormat,
  bytes: Uint8Array,
): OcctImportResult {
  switch (format) {
    case 'step':
      return occt.ReadStepFile(bytes, OCCT_TRIANGULATION_PARAMS);
    case 'iges':
      return occt.ReadIgesFile(bytes, OCCT_TRIANGULATION_PARAMS);
    case 'brep':
      return occt.ReadBrepFile(bytes, OCCT_TRIANGULATION_PARAMS);
  }
}

function formatWorkerError(err: unknown): string {
  if (err instanceof Error && err.message.length > 0) {
    return err.message;
  }
  return 'Failed to triangulate B-Rep CAD file.';
}

async function handleImportRequest(
  request: OcctWorkerRequest,
): Promise<{ response: OcctWorkerResponse; transfers: Transferable[] }> {
  try {
    const occt = await loadOcctModule();
    const bytes = new Uint8Array(request.buffer);
    const result = readBrepFormat(occt, request.format, bytes);

    if (!result.success) {
      return {
        response: {
          id: request.id,
          ok: false,
          error: `OpenCASCADE could not parse this ${request.format.toUpperCase()} file.`,
        },
        transfers: [],
      };
    }

    const packedMeshes: OcctPackedMesh[] = [];
    const transfers: Transferable[] = [];

    for (const mesh of result.meshes) {
      const rawPositions = mesh.attributes.position.array;
      if (rawPositions.length < 9) {
        continue;
      }
      if (mesh.index !== undefined && mesh.index.array.length < 3) {
        continue;
      }
      // occt-import-js returns plain JS Array<number>s; pack into typed arrays
      // backed by fresh transferable ArrayBuffers for zero-copy return.
      const positions = new Float32Array(rawPositions);
      transfers.push(positions.buffer);

      let indices: Uint32Array | null = null;
      if (mesh.index !== undefined) {
        indices = new Uint32Array(mesh.index.array);
        transfers.push(indices.buffer);
      }

      packedMeshes.push({ positions, indices });
    }

    if (packedMeshes.length === 0) {
      return {
        response: {
          id: request.id,
          ok: false,
          error: 'CAD file did not contain any triangulated 3D geometry.',
        },
        transfers: [],
      };
    }

    return {
      response: {
        id: request.id,
        ok: true,
        meshes: packedMeshes,
      },
      transfers,
    };
  } catch (err) {
    return {
      response: {
        id: request.id,
        ok: false,
        error: formatWorkerError(err),
      },
      transfers: [],
    };
  }
}

export type OcctBrepFormat = 'step' | 'iges' | 'brep';

export interface OcctPackedMesh {
  positions: Float32Array;
  indices: Uint32Array | null;
}

export interface OcctWorkerRequest {
  id: number;
  format: OcctBrepFormat;
  buffer: ArrayBuffer;
}

export type OcctWorkerResponse =
  | {
      id: number;
      ok: true;
      meshes: OcctPackedMesh[];
    }
  | {
      id: number;
      ok: false;
      error: string;
    };

const workerScope = self as unknown as WorkerScope;

workerScope.onmessage = (event: MessageEvent<OcctWorkerRequest>) => {
  const request = event.data;
  void handleImportRequest(request).then(({ response, transfers }) => {
    workerScope.postMessage(response, transfers);
  });
};
