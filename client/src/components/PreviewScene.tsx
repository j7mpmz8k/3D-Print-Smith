import {
  useEffect,
  useMemo,
  useRef,
  type ComponentRef,
  type MutableRefObject,
} from 'react';
import { useThree, type ThreeEvent } from '@react-three/fiber';
import { Grid, OrbitControls } from '@react-three/drei';
import * as THREE from 'three';
import type { LaserHit3d, ParsedModel } from '../lib/laserUtils';
import {
  buildIslandHighlightGeometry,
  type MeshIslandAnalysis,
} from '../lib/meshIslands';
import {
  buildOverhangHighlightGeometry,
  type MeasurePoint3d,
  type PrintabilityAnalysis,
} from '../lib/printabilityCheck';

const MAX_THUMBNAIL_WIDTH = 640;
const MAX_THUMBNAIL_HEIGHT = 480;
const MAX_SNAPSHOT_WIDTH = 800;
const MAX_SNAPSHOT_HEIGHT = 600;
const SNAPSHOT_JPEG_QUALITY = 0.85;
const SNAPSHOT_FALLBACK_QUALITY = 0.65;
const MAX_SNAPSHOT_DATA_URL_LENGTH = 680000;
const MAX_CLICK_ORBIT_DELTA = 4;
const NOOP_RAYCAST = (): void => {
  // Visual overlays (hover highlight, cutting plane) must never intercept
  // pointer hover/click raycasts meant for the model mesh underneath.
};

interface PreviewSceneProps {
  model: ParsedModel | null;
  wireframe: boolean;
  showOverhangs: boolean;
  printability: PrintabilityAnalysis | null;
  resetViewTick: number;
  orbitEnabled: boolean;
  planeCutVisible: boolean;
  planeCutZMm: number;
  deleteObjectActive: boolean;
  islandAnalysis: MeshIslandAnalysis | null;
  hoveredIslandId: number | null;
  onHoverIsland: (islandId: number | null) => void;
  onSelectDeleteIsland: (islandId: number) => void;
  measureActive: boolean;
  measurePointA: MeasurePoint3d | null;
  measurePointB: MeasurePoint3d | null;
  onPickMeasurePoint: (point: MeasurePoint3d) => void;
  onCameraInteract: () => void;
  captureVersionId: number | null;
  onThumbnailCaptured: ((versionId: number, pngBlob: Blob) => void) | null;
  sceneBridgeRef: MutableRefObject<SceneBridge | null>;
}

export interface SceneBridge {
  captureSnapshot: (laserCanvas: HTMLCanvasElement | null) => string | null;
  raycastSurfacePoint: (nx: number, ny: number) => LaserHit3d | null;
}

export default function PreviewScene(props: PreviewSceneProps) {
  const controlsRef = useRef<ComponentRef<typeof OrbitControls> | null>(null);
  const meshRef = useRef<THREE.Mesh | null>(null);
  const overlaysGroupRef = useRef<THREE.Group | null>(null);
  const camera = useThree().camera;
  const gl = useThree().gl;
  const scene = useThree().scene;
  const model = props.model;
  const resetViewTick = props.resetViewTick;
  const captureVersionId = props.captureVersionId;
  const modelRef = useRef(model);
  modelRef.current = model;
  const orbitEnabledRef = useRef(props.orbitEnabled);
  orbitEnabledRef.current = props.orbitEnabled;
  const onCameraInteractRef = useRef(props.onCameraInteract);
  onCameraInteractRef.current = props.onCameraInteract;
  const thumbnailCallbackRef = useRef(props.onThumbnailCaptured);
  thumbnailCallbackRef.current = props.onThumbnailCaptured;
  const capturedModelRef = useRef<ParsedModel | null>(null);
  const capturedVersionIdRef = useRef<number | null>(null);

  useEffect(() => {
    const bridgeRef = props.sceneBridgeRef;
    bridgeRef.current = {
      captureSnapshot(laserCanvas: HTMLCanvasElement | null): string | null {
        try {
          gl.render(scene, camera);
          const source = gl.domElement;
          if (source.width === 0 || source.height === 0) {
            return null;
          }
          const scale = Math.min(
            MAX_SNAPSHOT_WIDTH / source.width,
            MAX_SNAPSHOT_HEIGHT / source.height,
            1,
          );
          const outWidth = Math.max(1, Math.round(source.width * scale));
          const outHeight = Math.max(1, Math.round(source.height * scale));
          const offscreen = document.createElement('canvas');
          offscreen.width = outWidth;
          offscreen.height = outHeight;
          const context = offscreen.getContext('2d');
          if (context === null) {
            return null;
          }
          context.fillStyle = '#f4f1ea';
          context.fillRect(0, 0, outWidth, outHeight);
          context.drawImage(source, 0, 0, outWidth, outHeight);
          if (laserCanvas !== null && laserCanvas.width > 0 && laserCanvas.height > 0) {
            context.drawImage(laserCanvas, 0, 0, outWidth, outHeight);
          }
          let dataUrl = offscreen.toDataURL('image/jpeg', SNAPSHOT_JPEG_QUALITY);
          if (dataUrl.length > MAX_SNAPSHOT_DATA_URL_LENGTH) {
            dataUrl = offscreen.toDataURL('image/jpeg', SNAPSHOT_FALLBACK_QUALITY);
          }
          return dataUrl;
        } catch {
          return null;
        }
      },
      raycastSurfacePoint(nx: number, ny: number): LaserHit3d | null {
        const mesh = meshRef.current;
        const currentModel = modelRef.current;
        if (mesh === null || currentModel === null) {
          return null;
        }
        mesh.updateMatrixWorld();
        const raycaster = new THREE.Raycaster();
        const ndc = new THREE.Vector2(nx * 2 - 1, -(ny * 2 - 1));
        raycaster.setFromCamera(ndc, camera);
        const hits = raycaster.intersectObject(mesh, false);
        if (hits.length === 0) {
          return null;
        }
        const localPoint = mesh.worldToLocal(hits[0].point.clone());
        return {
          x: localPoint.x + currentModel.rawCenterX,
          y: localPoint.y + currentModel.rawCenterY,
          z: localPoint.z + currentModel.rawMinZ,
        };
      },
    };
    return () => {
      bridgeRef.current = null;
    };
  }, [gl, scene, camera, props.sceneBridgeRef]);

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
  }, [model, camera, resetViewTick]);

  useEffect(() => {
    if (model === null || captureVersionId === null) {
      return;
    }
    const targetVersionId = captureVersionId;

    let cancelled = false;
    let innerFrameId = 0;

    function captureThumbnail(): void {
      if (cancelled) {
        return;
      }
      if (
        capturedModelRef.current === model
        && capturedVersionIdRef.current === targetVersionId
      ) {
        return;
      }
      capturedModelRef.current = model;
      capturedVersionIdRef.current = targetVersionId;
      const callback = thumbnailCallbackRef.current;
      if (callback === null) {
        return;
      }
      const overlaysGroup = overlaysGroupRef.current;
      const prevOverlaysVisible = overlaysGroup !== null ? overlaysGroup.visible : true;
      try {
        if (overlaysGroup !== null) {
          overlaysGroup.visible = false;
        }
        gl.render(scene, camera);
        const source = gl.domElement;
        const scale = Math.min(
          MAX_THUMBNAIL_WIDTH / source.width,
          MAX_THUMBNAIL_HEIGHT / source.height,
          1,
        );
        const thumbnailWidth = Math.max(1, Math.round(source.width * scale));
        const thumbnailHeight = Math.max(1, Math.round(source.height * scale));
        const offscreen = document.createElement('canvas');
        offscreen.width = thumbnailWidth;
        offscreen.height = thumbnailHeight;
        const context = offscreen.getContext('2d');
        if (context === null) {
          return;
        }
        context.drawImage(source, 0, 0, thumbnailWidth, thumbnailHeight);
        offscreen.toBlob((blob) => {
          if (!cancelled && blob !== null) {
            callback(targetVersionId, blob);
          }
        }, 'image/png');
      } catch {
        // Snapshotting is best-effort: never crash the preview or show an error.
      } finally {
        if (overlaysGroup !== null && overlaysGroup.visible !== prevOverlaysVisible) {
          overlaysGroup.visible = prevOverlaysVisible;
          gl.render(scene, camera);
        }
      }
    }

    const outerFrameId = requestAnimationFrame(() => {
      innerFrameId = requestAnimationFrame(captureThumbnail);
    });

    return () => {
      cancelled = true;
      cancelAnimationFrame(outerFrameId);
      cancelAnimationFrame(innerFrameId);
    };
  }, [model, gl, scene, camera, captureVersionId]);

  const highlightGeometry = useMemo<THREE.BufferGeometry | null>(() => {
    if (
      !props.deleteObjectActive
      || model === null
      || props.islandAnalysis === null
      || props.hoveredIslandId === null
    ) {
      return null;
    }
    return buildIslandHighlightGeometry(
      model.geometry,
      props.hoveredIslandId,
      props.islandAnalysis,
    );
  }, [props.deleteObjectActive, model, props.islandAnalysis, props.hoveredIslandId]);

  useEffect(() => {
    return () => {
      if (highlightGeometry !== null) {
        highlightGeometry.dispose();
      }
    };
  }, [highlightGeometry]);

  const overhangGeometry = useMemo<THREE.BufferGeometry | null>(() => {
    if (
      !props.showOverhangs
      || model === null
      || props.printability === null
      || props.printability.overhangTriangleCount === 0
    ) {
      return null;
    }
    return buildOverhangHighlightGeometry(model.geometry, props.printability);
  }, [props.showOverhangs, model, props.printability]);

  useEffect(() => {
    return () => {
      if (overhangGeometry !== null) {
        overhangGeometry.dispose();
      }
    };
  }, [overhangGeometry]);

  const measureLine = useMemo<THREE.Line | null>(() => {
    if (
      !props.measureActive
      || props.measurePointA === null
      || props.measurePointB === null
    ) {
      return null;
    }
    const points = new Float32Array([
      props.measurePointA.x,
      props.measurePointA.y,
      props.measurePointA.z,
      props.measurePointB.x,
      props.measurePointB.y,
      props.measurePointB.z,
    ]);
    const lineGeometry = new THREE.BufferGeometry();
    lineGeometry.setAttribute('position', new THREE.BufferAttribute(points, 3));
    const lineMaterial = new THREE.LineBasicMaterial({
      color: '#06b6d4',
      depthTest: false,
    });
    const line = new THREE.Line(lineGeometry, lineMaterial);
    line.renderOrder = 4;
    line.raycast = NOOP_RAYCAST;
    return line;
  }, [props.measureActive, props.measurePointA, props.measurePointB]);

  useEffect(() => {
    return () => {
      if (measureLine !== null) {
        measureLine.geometry.dispose();
        if (measureLine.material instanceof THREE.Material) {
          measureLine.material.dispose();
        }
      }
    };
  }, [measureLine]);

  function resolveIslandFromFace(faceIndex: number | null | undefined): number | null {
    if (
      faceIndex === undefined
      || faceIndex === null
      || props.islandAnalysis === null
      || faceIndex < 0
      || faceIndex >= props.islandAnalysis.triangleIslandIds.length
    ) {
      return null;
    }
    return props.islandAnalysis.triangleIslandIds[faceIndex];
  }

  function handleMeshPointerMove(event: ThreeEvent<PointerEvent>): void {
    if (!props.deleteObjectActive) {
      return;
    }
    event.stopPropagation();
    const islandId = resolveIslandFromFace(event.faceIndex);
    if (islandId !== props.hoveredIslandId) {
      props.onHoverIsland(islandId);
    }
  }

  function handleMeshPointerOut(): void {
    if (props.deleteObjectActive && props.hoveredIslandId !== null) {
      props.onHoverIsland(null);
    }
  }

  function handleMeshClick(event: ThreeEvent<MouseEvent>): void {
    if (event.delta > MAX_CLICK_ORBIT_DELTA) {
      return;
    }
    if (props.measureActive) {
      event.stopPropagation();
      const mesh = meshRef.current;
      if (mesh !== null) {
        mesh.updateMatrixWorld();
        const localPoint = mesh.worldToLocal(event.point.clone());
        props.onPickMeasurePoint({
          x: localPoint.x,
          y: localPoint.y,
          z: localPoint.z,
        });
      }
      return;
    }
    if (!props.deleteObjectActive) {
      return;
    }
    event.stopPropagation();
    const islandId = resolveIslandFromFace(event.faceIndex);
    if (islandId !== null) {
      props.onSelectDeleteIsland(islandId);
    }
  }

  function handleControlsInteract(): void {
    if (orbitEnabledRef.current) {
      onCameraInteractRef.current();
    }
  }

  const cutPlaneSize =
    model === null ? 100 : Math.max(model.dimensions.x, model.dimensions.y, 40) * 1.4;
  const measurePinRadius =
    model === null ? 0.6 : Math.max(0.4, model.maxExtent * 0.014);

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
        <mesh
          ref={meshRef}
          geometry={model.geometry}
          rotation={[-Math.PI / 2, 0, 0]}
          onPointerMove={handleMeshPointerMove}
          onPointerOut={handleMeshPointerOut}
          onClick={handleMeshClick}
        >
          <meshStandardMaterial
            color="#c86414"
            roughness={0.45}
            metalness={0.08}
            wireframe={props.wireframe}
          />
        </mesh>
      ) : null}
      <group ref={overlaysGroupRef}>
        {overhangGeometry !== null ? (
          <mesh
            geometry={overhangGeometry}
            rotation={[-Math.PI / 2, 0, 0]}
            renderOrder={2}
            raycast={NOOP_RAYCAST}
          >
            <meshStandardMaterial
              color="#f97316"
              emissive="#c2410c"
              emissiveIntensity={0.25}
              roughness={0.45}
              metalness={0.05}
              side={THREE.DoubleSide}
              polygonOffset
              polygonOffsetFactor={-1}
              polygonOffsetUnits={-2}
            />
          </mesh>
        ) : null}
        {highlightGeometry !== null ? (
          <mesh
            geometry={highlightGeometry}
            rotation={[-Math.PI / 2, 0, 0]}
            renderOrder={3}
            raycast={NOOP_RAYCAST}
          >
            <meshStandardMaterial
              color="#ef4444"
              emissive="#991b1b"
              emissiveIntensity={0.35}
              transparent
              opacity={0.55}
              polygonOffset
              polygonOffsetFactor={-1}
              polygonOffsetUnits={-1}
              depthWrite={false}
            />
          </mesh>
        ) : null}
        {props.measureActive && model !== null ? (
          <group rotation={[-Math.PI / 2, 0, 0]}>
            {props.measurePointA !== null ? (
              <mesh
                position={[
                  props.measurePointA.x,
                  props.measurePointA.y,
                  props.measurePointA.z,
                ]}
                renderOrder={5}
                raycast={NOOP_RAYCAST}
              >
                <sphereGeometry args={[measurePinRadius, 16, 16]} />
                <meshBasicMaterial color="#06b6d4" depthTest={false} />
              </mesh>
            ) : null}
            {props.measurePointB !== null ? (
              <mesh
                position={[
                  props.measurePointB.x,
                  props.measurePointB.y,
                  props.measurePointB.z,
                ]}
                renderOrder={5}
                raycast={NOOP_RAYCAST}
              >
                <sphereGeometry args={[measurePinRadius, 16, 16]} />
                <meshBasicMaterial color="#06b6d4" depthTest={false} />
              </mesh>
            ) : null}
            {measureLine !== null ? <primitive object={measureLine} /> : null}
          </group>
        ) : null}
        {props.planeCutVisible && model !== null ? (
          <mesh
            position={[0, props.planeCutZMm, 0]}
            rotation={[-Math.PI / 2, 0, 0]}
            renderOrder={2}
            raycast={NOOP_RAYCAST}
          >
            <planeGeometry args={[cutPlaneSize, cutPlaneSize]} />
            <meshBasicMaterial
              color="#d97706"
              transparent
              opacity={0.3}
              side={THREE.DoubleSide}
              depthWrite={false}
            />
          </mesh>
        ) : null}
      </group>
      <OrbitControls
        ref={controlsRef}
        makeDefault
        enabled={props.orbitEnabled}
        enableDamping
        dampingFactor={0.08}
        onStart={handleControlsInteract}
        onChange={handleControlsInteract}
      />
    </>
  );
}
