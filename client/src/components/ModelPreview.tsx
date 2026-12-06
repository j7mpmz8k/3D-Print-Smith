import { useEffect, useMemo, useRef, type ComponentRef } from 'react';
import { Canvas, useThree } from '@react-three/fiber';
import { Grid, OrbitControls } from '@react-three/drei';
import * as THREE from 'three';
import { STLLoader } from 'three/examples/jsm/loaders/STLLoader.js';
import { useOpenScad } from '../hooks/useOpenScad';
import { downloadStl } from '../lib/stlDownload';
import './ModelPreview.css';

interface ModelPreviewProps {
  scadCode: string;
  downloadFileName: string;
}

interface DimensionsMm {
  x: number;
  y: number;
  z: number;
}

interface ParsedModel {
  geometry: THREE.BufferGeometry;
  dimensions: DimensionsMm;
}

interface ParseOutcome {
  model: ParsedModel | null;
  error: string | null;
}

function parseAndCenterStl(stl: ArrayBuffer): ParsedModel {
  const loader = new STLLoader();
  const geometry = loader.parse(stl);
  geometry.computeBoundingBox();

  const box = geometry.boundingBox;
  if (box === null || box.isEmpty()) {
    return {
      geometry,
      dimensions: { x: 0, y: 0, z: 0 },
    };
  }

  const sizeX = Math.max(0, box.max.x - box.min.x);
  const sizeY = Math.max(0, box.max.y - box.min.y);
  const sizeZ = Math.max(0, box.max.z - box.min.z);

  const centerX = (box.min.x + box.max.x) / 2;
  const centerY = (box.min.y + box.max.y) / 2;
  geometry.translate(-centerX, -centerY, -box.min.z);
  geometry.computeBoundingBox();
  geometry.computeBoundingSphere();

  if (!geometry.getAttribute('normal')) {
    geometry.computeVertexNormals();
  }

  return {
    geometry,
    dimensions: { x: sizeX, y: sizeY, z: sizeZ },
  };
}

function formatMm(value: number): string {
  return value.toFixed(1);
}

interface SceneProps {
  model: ParsedModel | null;
}

function PreviewScene(props: SceneProps) {
  const controlsRef = useRef<ComponentRef<typeof OrbitControls> | null>(null);
  const camera = useThree().camera;
  const model = props.model;

  useEffect(() => {
    if (model === null) {
      return;
    }

    const { x, y, z } = model.dimensions;
    const maxDim = Math.max(x, y, z, 20);
    const distance = maxDim * 1.65;
    const targetY = z / 2;

    camera.position.set(distance * 0.8, targetY + distance * 0.6, distance * 0.85);
    camera.lookAt(0, targetY, 0);
    camera.updateProjectionMatrix();

    const controls = controlsRef.current;
    if (controls !== null) {
      controls.target.set(0, targetY, 0);
      controls.update();
    }
  }, [model, camera]);

  return (
    <>
      <color attach="background" args={['#f4f1ea']} />
      <ambientLight intensity={0.65} />
      <directionalLight position={[120, 180, 140]} intensity={1.05} />
      <directionalLight position={[-100, 80, -120]} intensity={0.45} />
      <Grid
        args={[220, 220]}
        position={[0, 0, 0]}
        cellSize={10}
        cellThickness={0.6}
        cellColor="#c9bda6"
        sectionSize={50}
        sectionThickness={1.1}
        sectionColor="#8f3f06"
        fadeDistance={420}
        fadeStrength={1}
      />
      {model !== null ? (
        <mesh geometry={model.geometry} rotation={[-Math.PI / 2, 0, 0]}>
          <meshStandardMaterial color="#c86414" roughness={0.45} metalness={0.08} />
        </mesh>
      ) : null}
      <OrbitControls ref={controlsRef} makeDefault enableDamping dampingFactor={0.08} />
    </>
  );
}

export default function ModelPreview(props: ModelPreviewProps) {
  const renderState = useOpenScad(props.scadCode);

  // STL bytes from the worker are trusted shape-wise but can still be corrupt;
  // a throwing loader must degrade to an error state, never crash the page.
  const parseOutcome = useMemo<ParseOutcome>(() => {
    if (renderState.stl === null) {
      return { model: null, error: null };
    }
    try {
      return { model: parseAndCenterStl(renderState.stl), error: null };
    } catch (err) {
      const message = err instanceof Error ? err.message : 'The model could not be displayed.';
      return { model: null, error: message };
    }
  }, [renderState.stl]);
  const parsedModel = parseOutcome.model;

  useEffect(() => {
    return () => {
      if (parsedModel !== null) {
        parsedModel.geometry.dispose();
      }
    };
  }, [parsedModel]);

  function handleDownload(): void {
    if (renderState.stl === null) {
      return;
    }
    downloadStl(renderState.stl, props.downloadFileName);
  }

  return (
    <section className="model-preview" aria-label="3D model preview">
      <div className="model-preview-toolbar">
        <div className="model-preview-dimensions">
          {parsedModel !== null ? (
            <span>
              {formatMm(parsedModel.dimensions.x)} × {formatMm(parsedModel.dimensions.y)} ×{' '}
              {formatMm(parsedModel.dimensions.z)} mm
            </span>
          ) : (
            <span className="muted">No model rendered</span>
          )}
        </div>
        <button
          type="button"
          className="btn btn-primary model-preview-download"
          disabled={renderState.stl === null}
          onClick={handleDownload}
        >
          Download STL
        </button>
      </div>

      <div className="model-preview-viewport">
        <Canvas
          gl={{ preserveDrawingBuffer: true, antialias: true }}
          camera={{ position: [90, 70, 90], fov: 45, near: 0.1, far: 5000 }}
        >
          <PreviewScene model={parsedModel} />
        </Canvas>

        {renderState.status === 'rendering' ? (
          <div className="model-preview-overlay" role="status" aria-live="polite">
            <span className="model-preview-spinner" aria-hidden="true" />
            <span>Rendering…</span>
          </div>
        ) : null}

        {renderState.status === 'idle' && parsedModel === null ? (
          <div className="model-preview-empty muted">
            Write OpenSCAD code or generate a lithophane to preview it in 3D.
          </div>
        ) : null}
      </div>

      {renderState.status === 'error' && renderState.error !== null ? (
        <div className="model-preview-error" role="alert">
          <div className="model-preview-error-title">OpenSCAD compile error</div>
          <pre className="model-preview-stderr">{renderState.error}</pre>
        </div>
      ) : null}

      {parseOutcome.error !== null ? (
        <div className="model-preview-error" role="alert">
          <div className="model-preview-error-title">Model preview error</div>
          <pre className="model-preview-stderr">{parseOutcome.error}</pre>
        </div>
      ) : null}
    </section>
  );
}
