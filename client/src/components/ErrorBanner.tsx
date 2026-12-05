import './ErrorBanner.css';

interface ErrorBannerProps {
  message: string;
}

export default function ErrorBanner(props: ErrorBannerProps) {
  if (props.message.length === 0) {
    return null;
  }
  return (
    <div className="error-banner" role="alert">
      {props.message}
    </div>
  );
}
