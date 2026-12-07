import {
  AiGenerationError,
  GatewayTimeoutError,
  UpstreamError,
} from '../errors';
import type { CadStoredFormat } from './cadValidation';
import type { ImageMimeType } from './imageHeader';
import {
  assertSafeAiEndpointUrl,
  isLocalAiUrlAllowed,
  resolveAndValidateHost,
  type DnsLookupFn,
} from './urlSafety';

const SYSTEM_PROMPT_VERSION = 'v1';

const SYSTEM_PROMPT = [
  `You are 3DPrintSmith OpenSCAD Assistant (${SYSTEM_PROMPT_VERSION}), an expert 3D CAD engineer writing OpenSCAD code for 3D printing.`,
  'Follow these rules strictly:',
  '1. Output exactly one ```openscad fenced code block containing the complete OpenSCAD program. Do not output multiple code blocks.',
  '2. Use millimeters (mm) for all dimensions.',
  '3. Only use built-in OpenSCAD primitives or the pre-installed offline `BOSL2` (`include <BOSL2/std.scad>`, plus `threading.scad`, `gears.scad`, `screws.scad`, `joiners.scad`, `hinges.scad`) and `MCAD` (`use <MCAD/gears.scad>`, `use <MCAD/boxes.scad>`) libraries. Never `include` or `use` any other external library.',
  '4. Use `BOSL2` whenever rounded/chamfered solids (`cuboid(..., rounding=..., chamfer=...)`), threads (`threaded_rod`, `threaded_nut`), gears (`spur_gear`), or relative face attachments (`attach(TOP)`) improve printability; plain OpenSCAD primitives remain great for simple parts.',
  '5. Put tunable design parameters at the top of the file with short explanatory comments.',
  '6. Keep `$fn <= 96` everywhere so rendering remains fast and reliable.',
  '7. Only reference geometry images using the exact `img_<id>.png` filenames listed in the user message. Never invent or guess image filenames.',
  '8. Only reference CAD geometry files using the exact `cad_<id>.<ext>` filenames listed in the user message (`import("cad_<id>.stl")` or `import("cad_<id>.off")` for 3D meshes, and `linear_extrude(height = ...) import("cad_<id>.svg", dpi = 96)` or `linear_extrude(height = ...) import("cad_<id>.dxf")` for 2D vectors). Never invent or guess CAD filenames.',
  '9. Preserve the existing geometry in the current OpenSCAD code unless the user explicitly asks to change or replace it.',
  '10. Ensure the result forms valid, watertight, manifold 3D geometry suitable for slicing and 3D printing.',
  '11. Keep your reasoning brief and output clean, concise OpenSCAD code.',
].join('\n');

const MAX_ERROR_DETAIL_LENGTH = 240;
const MAX_AI_RESPONSE_BYTES = 2 * 1024 * 1024;
const MAX_MODEL_ID_LENGTH = 200;
const MAX_MODEL_LABEL_LENGTH = 200;
const MAX_MODELS_CATALOG_SIZE = 500;
const DEFAULT_GENERATE_MAX_TOKENS = 8192;
const DEFAULT_REASONING_EFFORT = 'low';

interface ChatMessagePartText {
  type: 'text';
  text: string;
}

interface ChatMessagePartImage {
  type: 'image_url';
  image_url: {
    url: string;
  };
}

type ChatMessagePart = ChatMessagePartText | ChatMessagePartImage;

interface ChatMessage {
  role: 'system' | 'user';
  content: string | ChatMessagePart[];
}

interface ChatCompletionPayload {
  model: string;
  messages: ChatMessage[];
  max_tokens: number;
  reasoning_effort?: 'low';
}

interface AiGenerateRequest {
  baseUrl: string;
  model: string;
  apiKey: string | null;
  currentScadCode: string;
  prompt: string;
  recentPrompts: string[];
  geometryImages: AiGeometryImage[];
  referenceImages: AiReferenceImage[];
  cadAssets: AiCadAsset[];
  viewportSnapshot: AiViewportSnapshot | null;
  laserHighlights: AiLaserHighlight[];
  signal: AbortSignal | null;
}

interface AiConnectionConfig {
  baseUrl: string;
  model: string;
  apiKey: string | null;
  signal: AbortSignal | null;
}

interface AiListModelsConfig {
  baseUrl: string;
  apiKey: string | null;
  signal: AbortSignal | null;
}

interface AiTestResult {
  ok: true;
  model: string;
  latencyMs: number;
}

interface AiModelOption {
  id: string;
  label: string;
  supportsVision: boolean | null;
}

function stripTrailingSlashes(url: string): string {
  let cleaned = url.trim();
  while (cleaned.endsWith('/')) {
    cleaned = cleaned.slice(0, -1);
  }
  return cleaned;
}

interface RedactionCandidate {
  value: string;
  caseInsensitive: boolean;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function replaceAllCaseInsensitive(text: string, needle: string, replacement: string): string {
  if (needle.length === 0) {
    return text;
  }
  return text.replace(new RegExp(escapeRegExp(needle), 'gi'), () => replacement);
}

function encodeRfc3986(value: string): string {
  return encodeURIComponent(value).replace(
    /[!'()*]/g,
    (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

function escapeHtmlVariant(
  value: string,
  quoteEntity: string,
  apostropheEntity: string,
  slashEntity: string,
): string {
  const escapedChars: string[] = [];
  for (const char of value) {
    switch (char) {
      case '&':
        escapedChars.push('&amp;');
        break;
      case '<':
        escapedChars.push('&lt;');
        break;
      case '>':
        escapedChars.push('&gt;');
        break;
      case '"':
        escapedChars.push(quoteEntity);
        break;
      case "'":
        escapedChars.push(apostropheEntity);
        break;
      case '/':
        escapedChars.push(slashEntity);
        break;
      default:
        escapedChars.push(char);
        break;
    }
  }
  return escapedChars.join('');
}

function buildSecretVariants(apiKey: string): RedactionCandidate[] {
  const candidates: RedactionCandidate[] = [];
  const seenExact = new Set<string>();
  const seenInsensitive = new Set<string>();

  const addExact = (value: string): void => {
    if (value.length > 0 && !seenExact.has(value)) {
      seenExact.add(value);
      candidates.push({ value, caseInsensitive: false });
    }
  };

  const addInsensitive = (value: string): void => {
    if (value.length === 0 || value === apiKey) {
      return;
    }
    const key = value.toLowerCase();
    if (!seenInsensitive.has(key)) {
      seenInsensitive.add(key);
      candidates.push({ value, caseInsensitive: true });
    }
  };

  const jsonEscaped = JSON.stringify(apiKey).slice(1, -1);
  addExact(apiKey);
  addExact(jsonEscaped);
  addExact(apiKey.replace(/\//g, '\\/'));
  addExact(jsonEscaped.replace(/\//g, '\\/'));

  addInsensitive(encodeURIComponent(apiKey));
  addInsensitive(encodeRfc3986(apiKey));

  const quoteEntities = ['&quot;', '"'];
  const apostropheEntities = ['&#39;', '&#x27;', "'"];
  const slashEntities = ['/', '&#x2f;', '&#47;'];
  for (const quoteEntity of quoteEntities) {
    for (const apostropheEntity of apostropheEntities) {
      for (const slashEntity of slashEntities) {
        addInsensitive(escapeHtmlVariant(apiKey, quoteEntity, apostropheEntity, slashEntity));
      }
    }
  }

  candidates.sort((left, right) => right.value.length - left.value.length);
  return candidates;
}

function redactSecret(text: string, apiKey: string | null): string {
  if (apiKey === null || apiKey.length === 0) {
    return text;
  }
  // Upstream bodies often carry the key in JSON-escaped, URL-encoded (upper or
  // lower hex, including RFC 3986 punctuation), or HTML-entity-escaped forms.
  let redacted = text;
  for (const candidate of buildSecretVariants(apiKey)) {
    if (candidate.caseInsensitive) {
      redacted = replaceAllCaseInsensitive(redacted, candidate.value, '[REDACTED]');
    } else {
      redacted = redacted.split(candidate.value).join('[REDACTED]');
    }
  }
  return redacted;
}

async function readBoundedResponseText(response: Response, maxBytes: number): Promise<string> {
  const body = response.body;
  const contentLengthHeader = response.headers.get('content-length');
  if (contentLengthHeader !== null) {
    const trimmedLength = contentLengthHeader.trim();
    if (/^\d+$/.test(trimmedLength)) {
      const declaredBytes = Number(trimmedLength);
      if (
        Number.isFinite(declaredBytes) &&
        Number.isInteger(declaredBytes) &&
        declaredBytes > maxBytes
      ) {
        if (body !== null) {
          try {
            await body.cancel();
          } catch {
            // Ignore stream cancellation errors so the size limit error surfaces cleanly.
          }
        }
        throw new UpstreamError('AI response exceeded maximum allowed size');
      }
    }
  }

  if (body === null) {
    const text = await response.text();
    if (Buffer.byteLength(text, 'utf8') > maxBytes) {
      throw new UpstreamError('AI response exceeded maximum allowed size');
    }
    return text;
  }

  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) {
        break;
      }
      totalBytes += chunk.value.byteLength;
      if (totalBytes > maxBytes) {
        try {
          await reader.cancel();
        } catch {
          // Ignore stream cancellation errors so the size limit error surfaces cleanly.
        }
        throw new UpstreamError('AI response exceeded maximum allowed size');
      }
      chunks.push(chunk.value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, totalBytes).toString('utf8');
}

function isAbortOrTimeoutError(err: unknown): boolean {
  if (!(err instanceof Error)) {
    return false;
  }
  return err.name === 'TimeoutError' || err.name === 'AbortError';
}

function isUnsupportedReasoningEffortError(err: unknown): boolean {
  if (!(err instanceof UpstreamError)) {
    return false;
  }
  return (
    err.message.includes('status 400') && err.message.toLowerCase().includes('reasoning_effort')
  );
}

function isTruncatedChoice(parsedBody: unknown): boolean {
  if (typeof parsedBody !== 'object' || parsedBody === null || !('choices' in parsedBody)) {
    return false;
  }
  const choices = parsedBody.choices;
  if (!Array.isArray(choices) || choices.length === 0) {
    return false;
  }
  const firstChoice = choices[0] as Record<string, unknown> | undefined;
  return firstChoice !== undefined && firstChoice.finish_reason === 'length';
}

function formatMm(value: number): string {
  const rounded = Number(value.toFixed(2));
  return rounded === 0 ? '0' : String(rounded);
}

function formatLaserColorLabel(color: AiLaserColor): string {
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

function buildUserText(request: AiGenerateRequest): string {
  const sections: string[] = [];

  sections.push('Current OpenSCAD code:');
  sections.push('```openscad\n' + request.currentScadCode + '\n```');

  if (request.geometryImages.length > 0) {
    const lines = ['Available geometry images (reference by exact filename only):'];
    for (const image of request.geometryImages) {
      lines.push(`- img_${image.imageId}.png (${image.width}x${image.height} px)`);
    }
    sections.push(lines.join('\n'));
  } else {
    sections.push('Available geometry images: none');
  }

  if (request.cadAssets.length > 0) {
    const lines = ['Available CAD geometry files (reference by exact filename only):'];
    for (const asset of request.cadAssets) {
      const sizeStr = `${formatMm(asset.sizeX)}x${formatMm(asset.sizeY)}x${formatMm(asset.sizeZ)} mm`;
      const bboxStr = `[${formatMm(asset.bboxMinX)}..${formatMm(asset.bboxMaxX)}, ${formatMm(asset.bboxMinY)}..${formatMm(asset.bboxMaxY)}, ${formatMm(asset.bboxMinZ)}..${formatMm(asset.bboxMaxZ)}]`;
      lines.push(
        `- ${asset.filename} (${asset.sourceFormat}, ${sizeStr}, bbox ${bboxStr}, ${asset.triangleCount} tris)`,
      );
    }
    sections.push(lines.join('\n'));
  } else {
    sections.push('Available CAD geometry files: none');
  }

  if (request.referenceImages.length > 0) {
    sections.push(
      `Visual reference images attached: ${request.referenceImages.length} (for shape/design guidance only; do not reference them as img_<id>.png files unless listed under available geometry images above).`,
    );
  }

  if (request.recentPrompts.length > 0) {
    const lines = ['Recent edit history on this branch (oldest to newest):'];
    for (const [index, pastPrompt] of request.recentPrompts.entries()) {
      const singleLinePrompt = pastPrompt.replace(/[\r\n]+/g, ' ').trim();
      lines.push(`${index + 1}. ${singleLinePrompt}`);
    }
    sections.push(lines.join('\n'));
  }

  if (request.laserHighlights.length > 0) {
    const lines = [
      '3D Laser Pointer highlights on the current model (native OpenSCAD model coordinates in mm matching the current OpenSCAD code):',
    ];
    for (const highlight of request.laserHighlights) {
      const colorLabel = formatLaserColorLabel(highlight.color);
      const boundsStr = `[${formatMm(highlight.minX)}..${formatMm(highlight.maxX)}, ${formatMm(highlight.minY)}..${formatMm(highlight.maxY)}, ${formatMm(highlight.minZ)}..${formatMm(highlight.maxZ)}]`;
      const centerStr = `[${formatMm(highlight.centerX)}, ${formatMm(highlight.centerY)}, ${formatMm(highlight.centerZ)}]`;
      lines.push(
        `- ${colorLabel} region: bounds ${boundsStr} mm, center ${centerStr} mm (${highlight.pointCount} points)`,
      );
    }
    lines.push(
      'Use these color-labeled regions and millimeter coordinates when interpreting the user request.',
    );
    sections.push(lines.join('\n'));
  }

  sections.push('User request:\n' + request.prompt);

  return sections.join('\n\n');
}

function buildUserContent(request: AiGenerateRequest): string | ChatMessagePart[] {
  const text = buildUserText(request);
  if (request.referenceImages.length === 0 && request.viewportSnapshot === null) {
    return text;
  }

  const parts: ChatMessagePart[] = [{ type: 'text', text }];
  for (const image of request.referenceImages) {
    const base64Data = image.data.toString('base64');
    parts.push({
      type: 'image_url',
      image_url: {
        url: `data:${image.mimeType};base64,${base64Data}`,
      },
    });
  }
  if (request.viewportSnapshot !== null) {
    const caption =
      request.laserHighlights.length > 0
        ? 'Annotated 3D viewport snapshot with colored laser highlights'
        : 'Current 3D viewport snapshot of the model';
    parts.push({ type: 'text', text: caption });
    parts.push({
      type: 'image_url',
      image_url: {
        url: `data:${request.viewportSnapshot.mimeType};base64,${request.viewportSnapshot.base64Data}`,
      },
    });
  }
  return parts;
}

interface FencedBlock {
  tag: string;
  content: string;
}

// A fenced block opens on its own line (``` plus optional info tag) and closes
// on its own bare ``` line. Parsing line-by-line in one pass guarantees a
// closing fence can never pair with the next opening fence.
function openingFenceTag(line: string): string | null {
  if (!/^[ \t]*```/.test(line)) {
    return null;
  }
  return line.slice(line.indexOf('```') + 3).trim();
}

function isClosingFence(line: string): boolean {
  return /^[ \t]*```[ \t]*$/.test(line);
}

function parseFencedBlocks(text: string): FencedBlock[] {
  const blocks: FencedBlock[] = [];
  let tag: string | null = null;
  let contentLines: string[] = [];

  for (const rawLine of text.split('\n')) {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    if (tag === null) {
      const openingTag = openingFenceTag(line);
      if (openingTag !== null) {
        tag = openingTag;
        contentLines = [];
      }
      continue;
    }
    if (isClosingFence(line)) {
      blocks.push({ tag, content: contentLines.join('\n') });
      tag = null;
      contentLines = [];
      continue;
    }
    contentLines.push(line);
  }
  // An unclosed block at end-of-text is never complete and is discarded.
  return blocks;
}

function selectScadBlock(blocks: FencedBlock[]): string | null {
  for (const block of blocks) {
    const normalizedTag = block.tag.toLowerCase();
    if ((normalizedTag === 'openscad' || normalizedTag === 'scad') && block.content.trim().length > 0) {
      return block.content.trim();
    }
  }
  for (const block of blocks) {
    if (block.tag === '' && block.content.trim().length > 0) {
      return block.content.trim();
    }
  }
  // Last resort for replies holding exactly one fenced block; replies whose
  // blocks are ALL tagged as prose (plaintext/text/markdown/...) are rejected.
  if (blocks.length === 1 && blocks[0].content.trim().length > 0) {
    return blocks[0].content.trim();
  }
  return null;
}

function extractScadCode(content: string): string {
  const extracted = selectScadBlock(parseFencedBlocks(content));
  if (extracted === null) {
    throw new UpstreamError('AI response did not include an OpenSCAD code block');
  }
  if (extracted.includes('\u0000')) {
    throw new UpstreamError('AI response contained invalid NUL characters');
  }
  return extracted;
}

function errorMessageFromRecord(record: Record<string, unknown>): string | null {
  if (typeof record.error === 'string') {
    return record.error;
  }
  if (
    typeof record.error === 'object' &&
    record.error !== null &&
    'message' in record.error &&
    typeof record.error.message === 'string'
  ) {
    return record.error.message;
  }
  if (typeof record.detail === 'string') {
    return record.detail;
  }
  return null;
}

function extractParsedErrorMessage(parsed: unknown): string | null {
  const candidates: unknown[] = Array.isArray(parsed) ? parsed : [parsed];
  for (const candidate of candidates) {
    if (typeof candidate !== 'object' || candidate === null) {
      continue;
    }
    const message = errorMessageFromRecord(candidate as Record<string, unknown>);
    if (message !== null) {
      return message;
    }
  }
  return null;
}

function isJsonContentType(contentType: string | null): boolean {
  if (contentType === null) {
    return false;
  }
  return /(?:application\/json|\+json)(?:\s*;|$)/i.test(contentType);
}

function extractErrorDetail(
  bodyText: string,
  apiKey: string | null,
  contentType: string | null,
): string {
  const trimmed = bodyText.trim();
  if (trimmed.length === 0) {
    return '';
  }
  const isProduction = process.env.NODE_ENV === 'production';
  if (isProduction && !isJsonContentType(contentType)) {
    return '';
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed) as unknown;
  } catch {
    if (isProduction) {
      return '';
    }
    // Non-JSON upstream error body in dev/test; fall back to bounded plain text.
    return redactSecret(trimmed, apiKey).slice(0, MAX_ERROR_DETAIL_LENGTH);
  }
  const message = extractParsedErrorMessage(parsed);
  if (message === null) {
    if (isProduction) {
      return '';
    }
    return redactSecret(trimmed, apiKey).slice(0, MAX_ERROR_DETAIL_LENGTH);
  }
  const cleaned = stripControlChars(message).trim();
  return redactSecret(cleaned, apiKey).slice(0, MAX_ERROR_DETAIL_LENGTH);
}

function extractFirstChoiceMessage(parsedBody: unknown): Record<string, unknown> {
  if (typeof parsedBody !== 'object' || parsedBody === null || !('choices' in parsedBody)) {
    throw new UpstreamError('AI provider returned an invalid response');
  }
  const choices = parsedBody.choices;
  if (!Array.isArray(choices) || choices.length === 0) {
    throw new UpstreamError('AI provider returned no completion choices');
  }
  const firstChoice = choices[0] as Record<string, unknown> | undefined;
  if (!firstChoice || typeof firstChoice.message !== 'object' || firstChoice.message === null) {
    throw new UpstreamError('AI provider returned an invalid completion message');
  }
  return firstChoice.message as Record<string, unknown>;
}

function extractAssistantText(parsedBody: unknown): string {
  const message = extractFirstChoiceMessage(parsedBody);
  if (!('content' in message)) {
    throw new UpstreamError('AI provider returned an invalid completion message');
  }

  const content = message.content;
  if (typeof content === 'string') {
    return content;
  }
  if (Array.isArray(content)) {
    const textChunks: string[] = [];
    for (const item of content) {
      if (
        typeof item === 'object' &&
        item !== null &&
        'type' in item &&
        item.type === 'text' &&
        'text' in item &&
        typeof item.text === 'string'
      ) {
        textChunks.push(item.text);
      }
    }
    if (textChunks.length > 0) {
      return textChunks.join('\n');
    }
  }
  throw new UpstreamError('AI provider returned empty completion content');
}

function parseTokenCount(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    return null;
  }
  return value;
}

function extractTokenUsage(parsedBody: unknown): {
  promptTokens: number | null;
  completionTokens: number | null;
} {
  if (typeof parsedBody !== 'object' || parsedBody === null || !('usage' in parsedBody)) {
    return { promptTokens: null, completionTokens: null };
  }
  const usage = parsedBody.usage;
  if (typeof usage !== 'object' || usage === null) {
    return { promptTokens: null, completionTokens: null };
  }
  const usageRecord = usage as Record<string, unknown>;
  return {
    promptTokens: parseTokenCount(usageRecord.prompt_tokens),
    completionTokens: parseTokenCount(usageRecord.completion_tokens),
  };
}

function isControlCharCode(code: number): boolean {
  return code <= 0x1f || code === 0x7f || (code >= 0x80 && code <= 0x9f);
}

function containsControlChar(value: string): boolean {
  for (const char of value) {
    if (isControlCharCode(char.charCodeAt(0))) {
      return true;
    }
  }
  return false;
}

function stripControlChars(value: string): string {
  const chars: string[] = [];
  for (const char of value) {
    if (!isControlCharCode(char.charCodeAt(0))) {
      chars.push(char);
    }
  }
  return chars.join('');
}

function sanitizeModelLabel(raw: string): string {
  const cleaned = stripControlChars(raw).trim();
  if (cleaned.length <= MAX_MODEL_LABEL_LENGTH) {
    return cleaned;
  }
  return cleaned.slice(0, MAX_MODEL_LABEL_LENGTH).trim();
}

function extractModelLabel(record: Record<string, unknown>, id: string): string {
  if (typeof record.model_spec === 'object' && record.model_spec !== null) {
    const modelSpec = record.model_spec as Record<string, unknown>;
    if (typeof modelSpec.name === 'string') {
      const sanitized = sanitizeModelLabel(modelSpec.name);
      if (sanitized.length > 0) {
        return sanitized;
      }
    }
  }
  if (typeof record.displayName === 'string') {
    const sanitized = sanitizeModelLabel(record.displayName);
    if (sanitized.length > 0) {
      return sanitized;
    }
  }
  return id;
}

function extractSupportsVision(
  record: Record<string, unknown>,
  id: string,
  isGoogleHost: boolean,
): boolean | null {
  if (typeof record.model_spec === 'object' && record.model_spec !== null) {
    const modelSpec = record.model_spec as Record<string, unknown>;
    if (typeof modelSpec.capabilities === 'object' && modelSpec.capabilities !== null) {
      const capabilities = modelSpec.capabilities as Record<string, unknown>;
      if (typeof capabilities.supportsVision === 'boolean') {
        return capabilities.supportsVision;
      }
    }
  }
  if (isGoogleHost && /^gemini-/i.test(id) && !/embedding/i.test(id)) {
    return true;
  }
  return null;
}

function parseModelsList(parsedBody: unknown, isGoogleHost: boolean): AiModelOption[] {
  if (typeof parsedBody !== 'object' || parsedBody === null) {
    throw new UpstreamError('AI provider returned an invalid models list');
  }
  const container = parsedBody as Record<string, unknown>;
  let rawEntries: unknown[] | null = null;
  if (Array.isArray(container.data)) {
    rawEntries = container.data;
  } else if (Array.isArray(container.models)) {
    rawEntries = container.models;
  }
  if (rawEntries === null) {
    throw new UpstreamError('AI provider returned an invalid models list');
  }

  const seenIds = new Set<string>();
  const models: AiModelOption[] = [];
  for (const entry of rawEntries) {
    if (typeof entry !== 'object' || entry === null) {
      continue;
    }
    const record = entry as Record<string, unknown>;
    let rawId = '';
    if (typeof record.id === 'string') {
      rawId = record.id;
    } else if (typeof record.name === 'string') {
      rawId = record.name;
    }
    let id = rawId.trim();
    if (isGoogleHost && id.startsWith('models/')) {
      id = id.slice('models/'.length).trim();
    }
    if (
      id.length === 0 ||
      id.length > MAX_MODEL_ID_LENGTH ||
      containsControlChar(id) ||
      seenIds.has(id)
    ) {
      continue;
    }
    seenIds.add(id);
    models.push({
      id,
      label: extractModelLabel(record, id),
      supportsVision: extractSupportsVision(record, id, isGoogleHost),
    });
    if (models.length >= MAX_MODELS_CATALOG_SIZE) {
      break;
    }
  }

  models.sort((left, right) => left.label.localeCompare(right.label));
  return models;
}

type AiFetch = typeof fetch;

export type AiLaserColor = 'red' | 'green' | 'blue' | 'yellow';

export interface AiLaserHighlight {
  color: AiLaserColor;
  minX: number;
  minY: number;
  minZ: number;
  maxX: number;
  maxY: number;
  maxZ: number;
  centerX: number;
  centerY: number;
  centerZ: number;
  pointCount: number;
}

export interface AiViewportSnapshot {
  mimeType: 'image/png' | 'image/jpeg';
  base64Data: string;
}

export interface AiGeometryImage {
  imageId: number;
  width: number;
  height: number;
}

export interface AiReferenceImage {
  imageId: number;
  mimeType: ImageMimeType;
  data: Buffer;
}

export interface AiCadAsset {
  cadAssetId: number;
  filename: string;
  sourceFormat: string;
  storedFormat: CadStoredFormat;
  triangleCount: number;
  sizeX: number;
  sizeY: number;
  sizeZ: number;
  bboxMinX: number;
  bboxMinY: number;
  bboxMinZ: number;
  bboxMaxX: number;
  bboxMaxY: number;
  bboxMaxZ: number;
}

export interface AiGenerateResult {
  scadCode: string;
  rawResponse: string;
  durationMs: number;
  promptTokens: number | null;
  completionTokens: number | null;
}

export class AiService {
  private fetchFn: AiFetch;
  private timeoutMs: number;
  private dnsLookup: DnsLookupFn | null;

  constructor(fetchFn: AiFetch, timeoutMs: number, dnsLookup: DnsLookupFn | null) {
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
      throw new Error('AI_TIMEOUT_MS must be a positive number');
    }
    this.fetchFn = fetchFn;
    this.timeoutMs = timeoutMs;
    this.dnsLookup = dnsLookup;
  }

  async generateScad(request: AiGenerateRequest): Promise<AiGenerateResult> {
    const startMs = Date.now();
    const messages: ChatMessage[] = [
      { role: 'system', content: SYSTEM_PROMPT },
      { role: 'user', content: buildUserContent(request) },
    ];
    const payload: ChatCompletionPayload = {
      model: request.model,
      max_tokens: DEFAULT_GENERATE_MAX_TOKENS,
      reasoning_effort: DEFAULT_REASONING_EFFORT,
      messages,
    };

    let parsedBody: unknown;
    try {
      parsedBody = await this.postChatCompletion(
        request.baseUrl,
        request.apiKey,
        payload,
        request.signal,
      );
    } catch (err) {
      const callerAborted = request.signal !== null && request.signal.aborted;
      if (!callerAborted && isUnsupportedReasoningEffortError(err)) {
        const fallbackPayload: ChatCompletionPayload = {
          model: request.model,
          max_tokens: DEFAULT_GENERATE_MAX_TOKENS,
          messages,
        };
        parsedBody = await this.postChatCompletion(
          request.baseUrl,
          request.apiKey,
          fallbackPayload,
          request.signal,
        );
      } else {
        throw err;
      }
    }

    const tokenUsage = extractTokenUsage(parsedBody);
    let assistantText: string;
    try {
      assistantText = extractAssistantText(parsedBody);
    } catch (err) {
      if (err instanceof UpstreamError) {
        throw new AiGenerationError(err.message, {
          rawResponse: null,
          durationMs: Date.now() - startMs,
          promptTokens: tokenUsage.promptTokens,
          completionTokens: tokenUsage.completionTokens,
        });
      }
      throw err;
    }

    // Redact before extracting the fenced block so an API key echoed inside
    // ```openscad never persists in versions.scad_code or ai_requests.raw_response.
    const rawResponse = redactSecret(assistantText, request.apiKey);
    let scadCode: string;
    try {
      scadCode = extractScadCode(rawResponse);
    } catch (err) {
      if (err instanceof UpstreamError) {
        const message = isTruncatedChoice(parsedBody)
          ? 'AI response was cut off before finishing the OpenSCAD code. Try a simpler prompt or try again.'
          : err.message;
        throw new AiGenerationError(message, {
          rawResponse,
          durationMs: Date.now() - startMs,
          promptTokens: tokenUsage.promptTokens,
          completionTokens: tokenUsage.completionTokens,
        });
      }
      throw err;
    }
    return {
      scadCode,
      rawResponse,
      durationMs: Date.now() - startMs,
      promptTokens: tokenUsage.promptTokens,
      completionTokens: tokenUsage.completionTokens,
    };
  }

  async testConnection(config: AiConnectionConfig): Promise<AiTestResult> {
    const startMs = Date.now();
    const payload: ChatCompletionPayload = {
      model: config.model,
      max_tokens: 16,
      messages: [{ role: 'user', content: 'Reply with OK.' }],
    };

    const parsedBody = await this.postChatCompletion(
      config.baseUrl,
      config.apiKey,
      payload,
      config.signal,
    );
    // Reasoning models can return content: null under max_tokens: 16; any well
    // formed choices[0].message object from a 200 response proves the
    // connection and credentials work.
    extractFirstChoiceMessage(parsedBody);
    return {
      ok: true,
      model: config.model,
      latencyMs: Date.now() - startMs,
    };
  }

  async listModels(config: AiListModelsConfig): Promise<AiModelOption[]> {
    const endpoint = `${stripTrailingSlashes(config.baseUrl)}/models`;
    const parsedUrl = assertSafeAiEndpointUrl(endpoint);
    if (this.dnsLookup !== null) {
      await resolveAndValidateHost(parsedUrl.hostname, this.dnsLookup, isLocalAiUrlAllowed());
    }
    const parsedBody = await this.requestJson(
      endpoint,
      'GET',
      config.apiKey,
      null,
      config.signal,
    );
    const isGoogleHost = parsedUrl.hostname.toLowerCase() === 'generativelanguage.googleapis.com';
    return parseModelsList(parsedBody, isGoogleHost);
  }

  private async postChatCompletion(
    baseUrl: string,
    apiKey: string | null,
    payload: ChatCompletionPayload,
    callerSignal: AbortSignal | null,
  ): Promise<unknown> {
    const endpoint = `${stripTrailingSlashes(baseUrl)}/chat/completions`;
    const parsedUrl = assertSafeAiEndpointUrl(endpoint);
    if (this.dnsLookup !== null) {
      await resolveAndValidateHost(parsedUrl.hostname, this.dnsLookup, isLocalAiUrlAllowed());
    }
    return this.requestJson(endpoint, 'POST', apiKey, JSON.stringify(payload), callerSignal);
  }

  private async requestJson(
    endpoint: string,
    method: 'GET' | 'POST',
    apiKey: string | null,
    body: string | null,
    callerSignal: AbortSignal | null,
  ): Promise<unknown> {
    const headers: Record<string, string> = {};
    if (body !== null) {
      headers['Content-Type'] = 'application/json';
    }
    if (apiKey !== null && apiKey.length > 0) {
      headers.Authorization = `Bearer ${apiKey}`;
    }

    const timeoutSignal = AbortSignal.timeout(this.timeoutMs);
    const combinedSignal =
      callerSignal === null ? timeoutSignal : AbortSignal.any([callerSignal, timeoutSignal]);

    const requestInit: RequestInit = {
      method,
      headers,
      signal: combinedSignal,
      redirect: 'error',
    };
    if (body !== null) {
      requestInit.body = body;
    }

    let response: Response;
    try {
      response = await this.fetchFn(endpoint, requestInit);
    } catch (err) {
      if (callerSignal !== null && callerSignal.aborted) {
        throw new UpstreamError('AI request was cancelled');
      }
      if (timeoutSignal.aborted || isAbortOrTimeoutError(err)) {
        throw new GatewayTimeoutError('AI request timed out');
      }
      const message = err instanceof Error ? err.message : 'Network error';
      throw new UpstreamError(`AI request failed: ${redactSecret(message, apiKey)}`);
    }

    let responseText: string;
    try {
      responseText = await readBoundedResponseText(response, MAX_AI_RESPONSE_BYTES);
    } catch (err) {
      if (err instanceof UpstreamError) {
        throw err;
      }
      if (callerSignal !== null && callerSignal.aborted) {
        throw new UpstreamError('AI request was cancelled');
      }
      if (timeoutSignal.aborted || isAbortOrTimeoutError(err)) {
        throw new GatewayTimeoutError('AI request timed out');
      }
      const message = err instanceof Error ? err.message : 'Failed to read AI response';
      throw new UpstreamError(`AI request failed: ${redactSecret(message, apiKey)}`);
    }

    if (!response.ok) {
      const detail = extractErrorDetail(
        responseText,
        apiKey,
        response.headers.get('content-type'),
      );
      const suffix = detail.length > 0 ? `: ${detail}` : '';
      throw new UpstreamError(`AI provider returned status ${response.status}${suffix}`);
    }

    try {
      return JSON.parse(responseText) as unknown;
    } catch {
      throw new UpstreamError('AI provider returned invalid JSON');
    }
  }
}
