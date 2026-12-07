import './MeasureControls.css';

export interface MeasurePoint3d {
  x: number;
  y: number;
  z: number;
}

interface MeasureControlsProps {
  pointA: MeasurePoint3d | null;
  pointB: MeasurePoint3d | null;
  onClear: () => void;
}

function formatAxisDelta(value: number): string {
  const formatted = value.toFixed(1);
  if (formatted === '-0.0') {
    return '0.0';
  }
  return formatted;
}

export default function MeasureControls(props: MeasureControlsProps) {
  const pointA = props.pointA;
  const pointB = props.pointB;
  const hasMeasurement = pointA !== null && pointB !== null;

  let readoutContent = (
    <span className="measure-controls-hint muted">
      Click any point on the model to start measuring.
    </span>
  );
  if (hasMeasurement) {
    const dx = Math.abs(pointB.x - pointA.x);
    const dy = Math.abs(pointB.y - pointA.y);
    const dz = Math.abs(pointB.z - pointA.z);
    const distance = Math.sqrt(dx * dx + dy * dy + dz * dz);
    readoutContent = (
      <>
        <span className="measure-controls-distance">
          Distance: {distance.toFixed(2)} mm
        </span>
        <span className="measure-controls-deltas">
          ΔX {formatAxisDelta(dx)} · ΔY {formatAxisDelta(dy)} · ΔZ {formatAxisDelta(dz)} mm
        </span>
      </>
    );
  } else if (pointA !== null) {
    readoutContent = (
      <span className="measure-controls-hint">
        Point A placed — click a second point to measure distance.
      </span>
    );
  }

  return (
    <div className="measure-controls" role="region" aria-label="3D Ruler measurements">
      <div className="measure-controls-readout" aria-live="polite">
        <span className="measure-controls-dot" aria-hidden="true" />
        {readoutContent}
      </div>

      <div className="measure-controls-actions">
        <button
          type="button"
          className="btn btn-ghost measure-action-btn"
          disabled={pointA === null}
          onClick={props.onClear}
        >
          Clear
        </button>
      </div>
    </div>
  );
}
