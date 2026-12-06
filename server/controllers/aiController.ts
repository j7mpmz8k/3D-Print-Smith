import type { NextFunction, Request, Response } from 'express';
import { BadRequestError, UpstreamError } from '../errors';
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
  type AiReferenceImage,
} from '../services/aiService';
import { parsePositiveIntId, requireSessionUserId } from './requestHelpers';

const MAX_PROMPT_LENGTH = 4000;
const MAX_REFERENCE_IMAGE_IDS = 6;
const MAX_GEOMETRY_IMAGE_IDS = 10;
const MAX_CAD_ASSET_IDS = 6;
const MAX_ASSET_ID = 2147483647;

interface AiGenerateInput {
  prompt: string;
  referenceImageIds: number[];
  geometryImageIds: number[];
  cadAssetIds: number[];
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

  return {
    prompt: trimmedPrompt,
    referenceImageIds,
    geometryImageIds,
    cadAssetIds,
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
      const loadedGeometries = await this.imageModel.getForProjectByIds(
        projectId,
        input.geometryImageIds,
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
      for (const image of loadedReferences) {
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

      const abortController = new AbortController();
      const onClose = (): void => {
        if (!res.writableEnded) {
          abortController.abort();
        }
      };
      res.on('close', onClose);

      // Captured BEFORE the LLM call: the AI edit is based on this version's
      // code, so a manual save landing mid-flight must never become the parent.
      const baseVersionId = project.latestVersion.versionId;
      const startMs = Date.now();
      let aiResult: AiGenerateResult | null = null;
      try {
        aiResult = await this.aiService.generateScad({
          baseUrl: settings.baseUrl,
          model: settings.model,
          apiKey: settings.apiKey,
          currentScadCode: project.latestVersion.scadCode,
          prompt: input.prompt,
          geometryImages,
          referenceImages,
          cadAssets,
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
        });

        res.status(201).json({ version });
      } catch (err) {
        const errorMessage = err instanceof Error ? err.message : 'AI generation failed';
        const durationMs = aiResult === null ? Date.now() - startMs : aiResult.durationMs;
        const rawResponse = aiResult === null ? null : aiResult.rawResponse;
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
          });
        } catch {
          // Preserve the primary error if logging itself fails.
        }
        throw err;
      } finally {
        res.off('close', onClose);
      }
    } catch (err) {
      next(err);
    }
  };
}
