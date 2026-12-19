import type { CadStoredFormat } from './cadValidation';
import type { ImageMimeType } from './imageHeader';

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
  '11. Never wrap an imported mesh (`import("cad_<id>.stl")` or `import("cad_<id>.off")`) or a concave/detailed 3D model in `hull()` or `minkowski()` as a shortcut to close non-manifold edges or connect floating parts — `hull()` collapses concave geometry into a convex block, and OpenSCAD cannot repair triangle defects inside external `.stl`/`.off` files.',
  '12. Keep your reasoning brief and output clean, concise OpenSCAD code.',
].join('\n');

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

export interface AiGenerateRequest {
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

export interface ChatMessage {
  role: 'system' | 'user';
  content: string | ChatMessagePart[];
}

export interface ChatCompletionPayload {
  model: string;
  messages: ChatMessage[];
  max_tokens: number;
  reasoning_effort?: 'low';
  stream?: boolean;
  stream_options?: {
    include_usage: boolean;
  };
}

export function buildSystemPrompt(): string {
  return SYSTEM_PROMPT;
}

export function buildUserContent(request: AiGenerateRequest): string | ChatMessagePart[] {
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
