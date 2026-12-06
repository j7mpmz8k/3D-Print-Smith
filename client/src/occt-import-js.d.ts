declare module 'occt-import-js' {
  export interface OcctImportParams {
    linearUnit: 'millimeter' | 'centimeter' | 'meter' | 'inch' | 'foot';
    linearDeflectionType: 'bounding_box_ratio' | 'absolute_value';
    linearDeflection: number;
    angularDeflection: number;
  }

  export interface OcctMeshAttributes {
    position: {
      array: number[];
    };
    normal?: {
      array: number[];
    };
  }

  export interface OcctMesh {
    name: string;
    color?: [number, number, number];
    attributes: OcctMeshAttributes;
    index?: {
      array: number[];
    };
  }

  export interface OcctImportResult {
    success: boolean;
    meshes: OcctMesh[];
  }

  export interface OcctModule {
    ReadStepFile(buffer: Uint8Array, params: OcctImportParams | null): OcctImportResult;
    ReadIgesFile(buffer: Uint8Array, params: OcctImportParams | null): OcctImportResult;
    ReadBrepFile(buffer: Uint8Array, params: OcctImportParams | null): OcctImportResult;
  }

  export default function occtimportjs(options?: {
    locateFile?: (path: string) => string;
  }): Promise<OcctModule>;
}

declare module 'occt-import-js/dist/occt-import-js.wasm?url' {
  const url: string;
  export default url;
}
