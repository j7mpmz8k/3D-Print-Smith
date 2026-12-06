import type { LaserColor } from '../api/aiApi';
import './LaserControls.css';

interface LaserControlsProps {
  activeColor: LaserColor;
  strokeCount: number;
  highlightedPointCount: number;
  onSelectColor: (color: LaserColor) => void;
  onUndo: () => void;
  onClear: () => void;
}

const LASER_COLORS: LaserColor[] = ['red', 'green', 'blue', 'yellow'];

export function getLaserColorHex(color: LaserColor): string {
  switch (color) {
    case 'red':
      return '#ef4444';
    case 'green':
      return '#22c55e';
    case 'blue':
      return '#3b82f6';
    case 'yellow':
      return '#eab308';
  }
}

export function getLaserColorLabel(color: LaserColor): string {
  switch (color) {
    case 'red':
      return 'Red';
    case 'green':
      return 'Green';
    case 'blue':
      return 'Blue';
    case 'yellow':
      return 'Yellow';
  }
}

export default function LaserControls(props: LaserControlsProps) {
  return (
    <div className="laser-controls" role="region" aria-label="3D Laser Pointer controls">
      <div className="laser-controls-swatches" role="group" aria-label="Laser colors">
        {LASER_COLORS.map((color) => {
          const isActive = props.activeColor === color;
          const label = getLaserColorLabel(color);
          const hex = getLaserColorHex(color);
          return (
            <button
              key={color}
              type="button"
              className={
                isActive
                  ? 'btn btn-ghost laser-swatch-btn laser-swatch-btn-active'
                  : 'btn btn-ghost laser-swatch-btn'
              }
              aria-pressed={isActive}
              onClick={() => props.onSelectColor(color)}
            >
              <span className="laser-swatch-dot" style={{ backgroundColor: hex }} aria-hidden="true" />
              <span>{label}</span>
            </button>
          );
        })}
      </div>

      <div className="laser-controls-actions">
        <button
          type="button"
          className="btn btn-ghost laser-action-btn"
          disabled={props.strokeCount === 0}
          onClick={props.onUndo}
        >
          Undo
        </button>
        <button
          type="button"
          className="btn btn-ghost laser-action-btn"
          disabled={props.strokeCount === 0}
          onClick={props.onClear}
        >
          Clear
        </button>
      </div>

      <span className="laser-controls-hint muted">
        {props.highlightedPointCount > 0
          ? `${props.highlightedPointCount} 3D pts marked — reference colors in AI Prompt`
          : 'Drag across the 3D model to mark regions for AI'}
      </span>
    </div>
  );
}
