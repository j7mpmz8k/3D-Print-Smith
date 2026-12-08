import { useEffect, useState } from 'react';
import { getCadAssetThumbnailUrl } from '../api/cadAssetsApi';
import './CadAssetThumb.css';

interface CadAssetThumbProps {
  cadAssetId: number;
  originalFilename: string;
  hasThumbnail: boolean;
}

function CadCubeFallback() {
  return (
    <svg viewBox="0 0 48 48" width="20" height="20" role="presentation" aria-hidden="true">
      <polygon
        points="24,5 43,14.5 43,33.5 24,43 5,33.5 5,14.5"
        fill="none"
        stroke="currentColor"
        strokeWidth="3"
        strokeLinejoin="round"
      />
      <polyline
        points="5,14.5 24,24 43,14.5"
        fill="none"
        stroke="currentColor"
        strokeWidth="3"
        strokeLinejoin="round"
      />
      <line x1="24" y1="24" x2="24" y2="43" stroke="currentColor" strokeWidth="3" />
    </svg>
  );
}

export default function CadAssetThumb(props: CadAssetThumbProps) {
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    setFailed(false);
  }, [props.cadAssetId, props.hasThumbnail]);

  const showImage = props.hasThumbnail && !failed;

  return (
    <span className="cad-thumb-box">
      {showImage ? (
        <img
          src={getCadAssetThumbnailUrl(props.cadAssetId)}
          alt={props.originalFilename}
          className="cad-thumb-img"
          loading="lazy"
          onError={() => setFailed(true)}
        />
      ) : (
        <CadCubeFallback />
      )}
    </span>
  );
}
