import type { NextFunction, Request, Response } from 'express';
import {
  AiGenerationError,
  BadRequestError,
  PayloadTooLargeError,
  TooManyRequestsError,
  UpstreamError,
} from '../errors';
import { AiRequestModel } from '../models/aiRequestModel';
import { AiSettingsModel } from '../models/aiSettingsModel';
import { CadAssetModel } from '../models/cadAssetModel';
import { ImageModel } from '../models/imageModel';
import { ProjectModel } from '../models/projectModel';
import { VersionModel, type VersionDetail } from '../models/versionModel';
import {
  AiService,
  type AiCadAsset,
  type AiGenerateResult,
  type AiGeometryImage,
  type AiLaserColor,
  type AiLaserHighlight,
  type AiReferenceImage,
  type AiViewportSnapshot,
} from '../services/aiService';
import { inspectImageBuffer } from '../services/imageHeader';
import { parsePositiveIntId, requireSessionUserId } from './requestHelpers';

const MAX_PROMPT_LENGTH = 4000;
const MAX_REFERENCE_IMAGE_IDS = 6;
const MAX_GEOMETRY_IMAGE_IDS = 10;
const MAX_CAD_ASSET_IDS = 6;
const MAX_ASSET_ID = 2147483647;
const MAX_VIEWPORT_SNAPSHOT_BYTES = 512 * 1024;
const MAX_VIEWPORT_SNAPSHOT_BASE64_LENGTH = Math.ceil((MAX_VIEWPORT_SNAPSHOT_BYTES * 4) / 3) + 4;
const MAX_LASER_HIGHLIGHTS = 8;
const MAX_LASER_POINT_COUNT = 100000;
const MAX_LASER_COORD_MM = 1000000;
const MAX_RECENT_PROMPTS = 3;
const MAX_CONCURRENT_AI_PER_USER = 2;
const MAX_AI_REFERENCE_IMAGE_BYTES = 2 * 1024 * 1024;
const MAX_AI_TOTAL_REFERENCE_BYTES = 6 * 1024 * 1024;
const VIEWPORT_SNAPSHOT_PATTERN = /^data:(image\/png|image\/jpeg);base64,([A-Za-z0-9+/=]+)$/;

interface AiGenerateInput {
  prompt: string;
  referenceImageIds: number[];
  geometryImageIds: number[];
  cadAssetIds: number[];
  viewportSnapshot: AiViewportSnapshot | null;
  laserHighlights: AiLaserHighlight[];
}

function parseIdArray(
  raw: unknown,
  fieldName: string,
  maxCount: number,
  pluralLabel: string,
  singularLabel: string,
): number[] {
  if (raw === undefined) {
    return [];
  }
  if (!Array.isArray(raw)) {
    throw new BadRequestError(`${fieldName} must be an array`);
  }
  if (raw.length > maxCount) {
    throw new BadRequestError(`${fieldName} may contain at most ${maxCount} ${pluralLabel}`);
  }

  const ids: number[] = [];
  for (const item of raw) {
    if (typeof item !== 'number' || !Number.isInteger(item) || item < 1 || item > MAX_ASSET_ID) {
      throw new BadRequestError(`${fieldName} must contain positive integer ${singularLabel} IDs`);
    }
    if (ids.includes(item)) {
      throw new BadRequestError(`${fieldName} must not contain duplicate ${singularLabel} IDs`);
    }
    ids.push(item);
  }
  return ids;
}

function parseViewportSnapshot(raw: unknown): AiViewportSnapshot | null {
  if (raw === undefined || raw === null) {
    return null;
  }
  if (typeof raw !== 'string') {
    throw new BadRequestError('viewportSnapshot must be a base64 PNG or JPEG data URL');
  }
  const match = VIEWPORT_SNAPSHOT_PATTERN.exec(raw);
  if (match === null) {
    throw new BadRequestError('viewportSnapshot must be a base64 PNG or JPEG data URL');
  }

  const declaredMimeType = match[1] as 'image/png' | 'image/jpeg';
  const rawBase64 = match[2];
  if (rawBase64.length > MAX_VIEWPORT_SNAPSHOT_BASE64_LENGTH) {
    throw new BadRequestError('viewportSnapshot must not exceed 512 KB');
  }

  const buffer = Buffer.from(rawBase64, 'base64');
  if (buffer.length === 0) {
    throw new BadRequestError('viewportSnapshot must be a base64 PNG or JPEG data URL');
  }
  if (buffer.length > MAX_VIEWPORT_SNAPSHOT_BYTES) {
    throw new BadRequestError('viewportSnapshot must not exceed 512 KB');
  }

  const header = inspectImageBuffer(buffer);
  if (header.mimeType !== declaredMimeType) {
    throw new BadRequestError('viewportSnapshot image data does not match declared MIME type');
  }

  return {
    mimeType: declaredMimeType,
    base64Data: buffer.toString('base64'),
  };
}

function parseLaserColor(raw: unknown): AiLaserColor {
  if (typeof raw !== 'string') {
    throw new BadRequestError('laserHighlights color must be red, green, blue, or yellow');
  }
  switch (raw) {
    case 'red':
    case 'green':
    case 'blue':
    case 'yellow':
      return raw;
    default:
      throw new BadRequestError('laserHighlights color must be red, green, blue, or yellow');
  }
}

function parseFiniteCoord(record: Record<string, unknown>, fieldName: string): number {
  const value = record[fieldName];
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new BadRequestError(`laserHighlights ${fieldName} must be a finite number`);
  }
  if (Math.abs(value) > MAX_LASER_COORD_MM) {
    throw new BadRequestError(
      `laserHighlights ${fieldName} must be between -${MAX_LASER_COORD_MM} and ${MAX_LASER_COORD_MM}`,
    );
  }
  return value;
}

function parseLaserHighlights(raw: unknown): AiLaserHighlight[] {
  if (raw === undefined) {
    return [];
  }
  if (!Array.isArray(raw)) {
    throw new BadRequestError('laserHighlights must be an array');
  }
  if (raw.length > MAX_LASER_HIGHLIGHTS) {
    throw new BadRequestError(
      `laserHighlights may contain at most ${MAX_LASER_HIGHLIGHTS} highlights`,
    );
  }

  const seenColors = new Set<AiLaserColor>();
  const highlights: AiLaserHighlight[] = [];
  for (const item of raw) {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) {
      throw new BadRequestError('laserHighlights items must be objects');
    }
    const record = item as Record<string, unknown>;
    const color = parseLaserColor(record.color);
    if (seenColors.has(color)) {
      throw new BadRequestError('laserHighlights must not contain duplicate colors');
    }
    seenColors.add(color);

    const minX = parseFiniteCoord(record, 'minX');
    const minY = parseFiniteCoord(record, 'minY');
    const minZ = parseFiniteCoord(record, 'minZ');
    const maxX = parseFiniteCoord(record, 'maxX');
    const maxY = parseFiniteCoord(record, 'maxY');
    const maxZ = parseFiniteCoord(record, 'maxZ');
    const centerX = parseFiniteCoord(record, 'centerX');
    const centerY = parseFiniteCoord(record, 'centerY');
    const centerZ = parseFiniteCoord(record, 'centerZ');

    if (minX > maxX || minY > maxY || minZ > maxZ) {
      throw new BadRequestError('laserHighlights min coordinates must not exceed max coordinates');
    }
    if (
      centerX < minX ||
      centerX > maxX ||
      centerY < minY ||
      centerY > maxY ||
      centerZ < minZ ||
      centerZ > maxZ
    ) {
      throw new BadRequestError(
        'laserHighlights center coordinates must fall within [min, max] bounds',
      );
    }

    const pointCount = record.pointCount;
    if (
      typeof pointCount !== 'number' ||
      !Number.isInteger(pointCount) ||
      pointCount < 1 ||
      pointCount > MAX_LASER_POINT_COUNT
    ) {
      throw new BadRequestError(
        `laserHighlights pointCount must be an integer between 1 and ${MAX_LASER_POINT_COUNT}`,
      );
    }

    highlights.push({
      color,
      minX,
      minY,
      minZ,
      maxX,
      maxY,
      maxZ,
      centerX,
      centerY,
      centerZ,
      pointCount,
    });
  }
  return highlights;
}

function parseGenerateInput(req: Request): AiGenerateInput {
  const body = req.body as Record<string, unknown> | undefined;
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new BadRequestError('Request body must be a JSON object');
  }
  if (typeof body.prompt !== 'string') {
    throw new BadRequestError('prompt is required');
  }
  if (body.prompt.includes('\u0000')) {
    throw new BadRequestError('prompt must not contain NUL characters');
  }

  const trimmedPrompt = body.prompt.trim();
  if (trimmedPrompt.length < 1 || trimmedPrompt.length > MAX_PROMPT_LENGTH) {
    throw new BadRequestError(`prompt must be between 1 and ${MAX_PROMPT_LENGTH} characters`);
  }

  const referenceImageIds = parseIdArray(
    body.referenceImageIds,
    'referenceImageIds',
    MAX_REFERENCE_IMAGE_IDS,
    'images',
    'image',
  );
  const geometryImageIds = parseIdArray(
    body.geometryImageIds,
    'geometryImageIds',
    MAX_GEOMETRY_IMAGE_IDS,
    'images',
    'image',
  );
  const cadAssetIds = parseIdArray(
    body.cadAssetIds,
    'cadAssetIds',
    MAX_CAD_ASSET_IDS,
    'CAD assets',
    'CAD asset',
  );
  const viewportSnapshot = parseViewportSnapshot(body.viewportSnapshot);
  const laserHighlights = parseLaserHighlights(body.laserHighlights);

  return {
    prompt: trimmedPrompt,
    referenceImageIds,
    geometryImageIds,
    cadAssetIds,
    viewportSnapshot,
    laserHighlights,
  };
}

export class AiController {
  private projectModel: ProjectModel;
  private versionModel: VersionModel;
  private imageModel: ImageModel;
  private cadAssetModel: CadAssetModel;
  private aiSettingsModel: AiSettingsModel;
  private aiRequestModel: AiRequestModel;
  private aiService: AiService;
  private inFlightByUser: Map<number, number>;

  constructor(
    projectModel: ProjectModel,
    versionModel: VersionModel,
    imageModel: ImageModel,
    cadAssetModel: CadAssetModel,
    aiSettingsModel: AiSettingsModel,
    aiRequestModel: AiRequestModel,
    aiService: AiService,
  ) {
    this.projectModel = projectModel;
    this.versionModel = versionModel;
    this.imageModel = imageModel;
    this.cadAssetModel = cadAssetModel;
    this.aiSettingsModel = aiSettingsModel;
    this.aiRequestModel = aiRequestModel;
    this.aiService = aiService;
    this.inFlightByUser = new Map<number, number>();
  }

  generate = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      const userId = requireSessionUserId(req);
      const projectId = parsePositiveIntId(req.params.projectId, 'Project');
      const project = await this.projectModel.getOwned(projectId, userId);
      const input = parseGenerateInput(req);

      const settings = await this.aiSettingsModel.getDecrypted(userId);
      if (settings === null) {
        throw new BadRequestError('Please configure your AI settings first');
      }

      const loadedReferences = await this.imageModel.getForProjectByIds(
        projectId,
        input.referenceImageIds,
      );
      const mergedGeometryImageIds: number[] = [];
      for (const imageId of input.geometryImageIds) {
        mergedGeometryImageIds.push(imageId);
      }
      for (const activeImage of project.latestVersion.images) {
        if (
          activeImage.role === 'geometry'
          && !mergedGeometryImageIds.includes(activeImage.imageId)
          && mergedGeometryImageIds.length < MAX_GEOMETRY_IMAGE_IDS
        ) {
          mergedGeometryImageIds.push(activeImage.imageId);
        }
      }
      const loadedGeometries = await this.imageModel.getForProjectByIds(
        projectId,
        mergedGeometryImageIds,
      );
      const mergedCadAssetIds: number[] = [];
      for (const cadAssetId of input.cadAssetIds) {
        mergedCadAssetIds.push(cadAssetId);
      }
      for (const activeCadAsset of project.latestVersion.cadAssets) {
        if (!mergedCadAssetIds.includes(activeCadAsset.cadAssetId)) {
          mergedCadAssetIds.push(activeCadAsset.cadAssetId);
        }
      }
      const loadedCadAssets = await this.cadAssetModel.getForProjectByIds(
        projectId,
        mergedCadAssetIds,
      );

      const referenceImages: AiReferenceImage[] = [];
      let totalReferenceBytes = 0;
      for (const image of loadedReferences) {
        if (image.data.byteLength > MAX_AI_REFERENCE_IMAGE_BYTES) {
          throw new PayloadTooLargeError('Each AI reference image must not exceed 2 MB');
        }
        totalReferenceBytes += image.data.byteLength;
        if (totalReferenceBytes > MAX_AI_TOTAL_REFERENCE_BYTES) {
          throw new PayloadTooLargeError('Combined AI reference images must not exceed 6 MB');
        }
        referenceImages.push({
          imageId: image.imageId,
          mimeType: image.mimeType,
          data: image.data,
        });
      }

      const geometryImages: AiGeometryImage[] = [];
      for (const image of loadedGeometries) {
        geometryImages.push({
          imageId: image.imageId,
          width: image.width,
          height: image.height,
        });
      }

      const cadAssets: AiCadAsset[] = [];
      for (const asset of loadedCadAssets) {
        cadAssets.push({
          cadAssetId: asset.cadAssetId,
          filename: asset.filename,
          sourceFormat: asset.sourceFormat,
          storedFormat: asset.storedFormat,
          triangleCount: asset.triangleCount,
          sizeX: asset.sizeX,
          sizeY: asset.sizeY,
          sizeZ: asset.sizeZ,
          bboxMinX: asset.bboxMinX,
          bboxMinY: asset.bboxMinY,
          bboxMinZ: asset.bboxMinZ,
          bboxMaxX: asset.bboxMaxX,
          bboxMaxY: asset.bboxMaxY,
          bboxMaxZ: asset.bboxMaxZ,
        });
      }

      // Captured BEFORE the LLM call: the AI edit is based on this version's
      // code, so a manual save landing mid-flight must never become the parent.
      const baseVersionId = project.latestVersion.versionId;
      const recentPrompts = await this.versionModel.getAncestorPrompts(
        projectId,
        baseVersionId,
        MAX_RECENT_PROMPTS,
      );

      const currentInFlight = this.inFlightByUser.get(userId);
      const activeCount = currentInFlight === undefined ? 0 : currentInFlight;
      if (activeCount >= MAX_CONCURRENT_AI_PER_USER) {
        throw new TooManyRequestsError(
          'Too many concurrent AI generations in progress; please wait for an active request to finish',
          5,
        );
      }
      this.inFlightByUser.set(userId, activeCount + 1);

      const abortController = new AbortController();
      const onClose = (): void => {
        if (!res.writableEnded) {
          abortController.abort();
        }
      };
      res.on('close', onClose);
      const startMs = Date.now();
      let aiResult: AiGenerateResult | null = null;
      try {
        aiResult = await this.aiService.generateScad({
          baseUrl: settings.baseUrl,
          model: settings.model,
          apiKey: settings.apiKey,
          currentScadCode: project.latestVersion.scadCode,
          prompt: input.prompt,
          recentPrompts,
          geometryImages,
          referenceImages,
          cadAssets,
          viewportSnapshot: input.viewportSnapshot,
          laserHighlights: input.laserHighlights,
          signal: abortController.signal,
        });

        if (abortController.signal.aborted) {
          throw new UpstreamError('AI request was cancelled');
        }

        let version: VersionDetail;
        try {
          version = await this.versionModel.create({
            projectId,
            parentVersionId: baseVersionId,
            scadCode: aiResult.scadCode,
            source: 'ai',
            prompt: input.prompt,
            referenceImageIds: input.referenceImageIds,
          });
        } catch (saveErr) {
          if (saveErr instanceof BadRequestError) {
            throw new UpstreamError(saveErr.message);
          }
          throw saveErr;
        }

        await this.aiRequestModel.log({
          userId,
          projectId,
          versionId: version.versionId,
          prompt: input.prompt,
          model: settings.model,
          status: 'success',
          rawResponse: aiResult.rawResponse,
          errorMessage: null,
          durationMs: aiResult.durationMs,
          promptTokens: aiResult.promptTokens,
          completionTokens: aiResult.completionTokens,
        });

        res.status(201).json({ version });
      } catch (err) {
        const errorMessage = err instanceof Error ? err.message : 'AI generation failed';
        let durationMs = Date.now() - startMs;
        let rawResponse: string | null = null;
        let promptTokens: number | null = null;
        let completionTokens: number | null = null;
        if (aiResult !== null) {
          durationMs = aiResult.durationMs;
          rawResponse = aiResult.rawResponse;
          promptTokens = aiResult.promptTokens;
          completionTokens = aiResult.completionTokens;
        } else if (err instanceof AiGenerationError) {
          durationMs = err.durationMs;
          rawResponse = err.rawResponse;
          promptTokens = err.promptTokens;
          completionTokens = err.completionTokens;
        }
        try {
          await this.aiRequestModel.log({
            userId,
            projectId,
            versionId: null,
            prompt: input.prompt,
            model: settings.model,
            status: 'error',
            rawResponse,
            errorMessage,
            durationMs,
            promptTokens,
            completionTokens,
          });
        } catch {
          // Preserve the primary error if logging itself fails.
        }
        throw err;
      } finally {
        res.off('close', onClose);
        const remaining = this.inFlightByUser.get(userId);
        if (remaining !== undefined) {
          if (remaining <= 1) {
            this.inFlightByUser.delete(userId);
          } else {
            this.inFlightByUser.set(userId, remaining - 1);
          }
        }
      }
    } catch (err) {
      next(err);
    }
  };
}
