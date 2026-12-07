import { BadRequestError } from '../errors';
import { validateAndCanonicalizeAiBaseUrl } from '../services/urlSafety';
import { containsForbiddenCharacter } from './textValidation';

const MAX_BASE_URL_LENGTH = 500;
const MIN_API_KEY_LENGTH = 8;
const MAX_API_KEY_LENGTH = 512;

export function validateBaseUrl(rawBaseUrl: string): string {
  const trimmed = rawBaseUrl.trim();
  if (containsForbiddenCharacter(trimmed)) {
    throw new BadRequestError('baseUrl contains invalid characters');
  }
  let normalized = trimmed;
  while (normalized.endsWith('/')) {
    normalized = normalized.slice(0, -1);
  }
  if (normalized.length < 1 || normalized.length > MAX_BASE_URL_LENGTH) {
    throw new BadRequestError(`baseUrl must be between 1 and ${MAX_BASE_URL_LENGTH} characters`);
  }
  const canonical = validateAndCanonicalizeAiBaseUrl(normalized);
  if (canonical.length > MAX_BASE_URL_LENGTH) {
    throw new BadRequestError(`baseUrl must be between 1 and ${MAX_BASE_URL_LENGTH} characters`);
  }
  return canonical;
}

export function validateApiKey(rawApiKey: string): string {
  const trimmed = rawApiKey.trim();
  if (trimmed.length === 0) {
    return trimmed;
  }
  // Short keys would leak most or all of the plaintext through keyLast4, and
  // oversized keys crash fetch() Headers ByteString conversion upstream.
  if (trimmed.length < MIN_API_KEY_LENGTH || trimmed.length > MAX_API_KEY_LENGTH) {
    throw new BadRequestError(
      `apiKey must be between ${MIN_API_KEY_LENGTH} and ${MAX_API_KEY_LENGTH} characters`,
    );
  }
  for (const char of trimmed) {
    const code = char.charCodeAt(0);
    if (code < 0x21 || code > 0x7e) {
      throw new BadRequestError('apiKey contains invalid characters');
    }
  }
  return trimmed;
}
