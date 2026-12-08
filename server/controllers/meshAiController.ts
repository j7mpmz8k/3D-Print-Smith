import type { NextFunction, Request, Response } from 'express';
import {
  BadRequestError,
  PayloadTooLargeError,
  TooManyRequestsError,
  UpstreamError,
} from '../errors';
import { AiRequestModel } from '../models/aiRequestModel';
import { CadAssetModel } from '../models/cadAssetModel';
import { ImageModel } from '../models/imageModel';
import {
  MeshAiSettingsModel,
  type MeshAiProvider,
  type UpsertMeshAiSettingsInput,
} from '../models/meshAiSettingsModel';
import { ProjectModel } from '../models/projectModel';
import { containsForbiddenDescriptionCharacter } from '../models/textValidation';
import { VersionModel, type VersionDetail } from '../models/versionModel';
import { redactSecret } from '../services/aiSecretRedaction';
import { validateCadBuffer } from '../services/cadValidation';
import { MeshAiService, type MeshReferenceImage } from '../services/meshAiService';
import { parsePositiveIntId, requireSessionUserId } from './requestHelpers';

const MAX_PROMPT_LENGTH = 1000;
const MAX_IMAGE_ID = 2147483647;
const MAX_REFERENCE_IMAGE_BYTES = 2 * 1024 * 1024;
const MAX_CONCURRENT_MESH_AI_PER_USER = 2;
const MAX_SLUG_LENGTH = 48;

interface MeshGenerateInput {
  prompt: string;
  referenceImageId: number | null;
}

function parseUpsertInput(req: Request): UpsertMeshAiSettingsInput {
  const body = req.body as Record<string, unknown> | undefined;
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new BadRequestError('Request body must be a JSON object');
  }
  if (typeof body.provider !== 'string' || typeof body.baseUrl !== 'string') {
    throw new BadRequestError('provider and baseUrl are required');
  }

  let apiKey = '';
  if (body.apiKey !== undefined && body.apiKey !== null) {
    if (typeof body.apiKey !== 'string') {
      throw new BadRequestError('apiKey must be a string');
    }
    apiKey = body.apiKey;
  }

  return {
    provider: body.provider,
    baseUrl: body.baseUrl,
    apiKey,
  };
}

function parseGenerateInput(req: Request): MeshGenerateInput {
  const body = req.body as Record<string, unknown> | undefined;
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new BadRequestError('Request body must be a JSON object');
  }

  let trimmedPrompt = '';
  if (body.prompt !== undefined && body.prompt !== null) {
    if (typeof body.prompt !== 'string') {
      throw new BadRequestError('prompt must be a string');
    }
    if (containsForbiddenDescriptionCharacter(body.prompt)) {
      throw new BadRequestError('prompt contains invalid characters');
    }
    trimmedPrompt = body.prompt.trim();
    if (trimmedPrompt.length > MAX_PROMPT_LENGTH) {
      throw new BadRequestError(`prompt must not exceed ${MAX_PROMPT_LENGTH} characters`);
    }
  }

  let referenceImageId: number | null = null;
  if (body.referenceImageId !== undefined && body.referenceImageId !== null) {
    const rawId = body.referenceImageId;
    if (
      typeof rawId !== 'number' ||
      !Number.isInteger(rawId) ||
      rawId < 1 ||
      rawId > MAX_IMAGE_ID
    ) {
      throw new BadRequestError('referenceImageId must be a positive integer');
    }
    referenceImageId = rawId;
  }

  if (trimmedPrompt.length === 0 && referenceImageId === null) {
    throw new BadRequestError('Provide a text prompt or select a reference image');
  }

  return {
    prompt: trimmedPrompt,
    referenceImageId,
  };
}

function stripFileExtension(filename: string): string {
  const trimmed = filename.trim();
  const lastDot = trimmed.lastIndexOf('.');
  if (lastDot > 0) {
    return trimmed.slice(0, lastDot);
  }
  return trimmed;
}

function slugifyMeshName(raw: string, maxLength: number): string {
  return raw
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, maxLength)
    .replace(/-+$/, '');
}

function buildMeshFilename(
  prompt: string,
  referenceImageFilename: string | null,
  extension: 'stl' | 'glb',
): string {
  if (prompt.length === 0 && referenceImageFilename !== null) {
    const stem = stripFileExtension(referenceImageFilename);
    const imageSlug = slugifyMeshName(stem, MAX_SLUG_LENGTH - 3);
    if (imageSlug.length > 0) {
      return `${imageSlug}-3d.${extension}`;
    }
    return `organic-mesh.${extension}`;
  }
  const rawSlug = slugifyMeshName(prompt, MAX_SLUG_LENGTH);
  const baseName = rawSlug.length > 0 ? rawSlug : 'organic-mesh';
  return `${baseName}.${extension}`;
}

function buildSelfHostedScadCode(cadAssetId: number): string {
  return (
    '// Organic 3D mesh generated via Self-Hosted Hunyuan3D\n' +
    'scale_factor = 1.0; // [0.2:0.05:3.0]\n' +
    'scale([scale_factor, scale_factor, scale_factor])\n' +
    `  import("cad_${cadAssetId}.stl");\n`
  );
}

function formatMeshUsageModel(provider: MeshAiProvider, hasReferenceImage: boolean): string {
  let providerLabel: string;
  switch (provider) {
    case 'self_hosted':
      providerLabel = 'Self-Hosted Hunyuan3D';
      break;
    case 'meshy':
      providerLabel = 'Meshy';
      break;
    case 'tripo':
      providerLabel = 'Tripo3D';
      break;
  }
  const inputModeLabel = hasReferenceImage ? 'Image-to-3D' : 'Text-to-3D';
  return `${providerLabel} (${inputModeLabel})`;
}

export class MeshAiController {
  private projectModel: ProjectModel;
  private versionModel: VersionModel;
  private imageModel: ImageModel;
  private cadAssetModel: CadAssetModel;
  private meshAiSettingsModel: MeshAiSettingsModel;
  private aiRequestModel: AiRequestModel;
  private meshAiService: MeshAiService;
  private inFlightByUser: Map<number, number>;

  constructor(
    projectModel: ProjectModel,
    versionModel: VersionModel,
    imageModel: ImageModel,
    cadAssetModel: CadAssetModel,
    meshAiSettingsModel: MeshAiSettingsModel,
    aiRequestModel: AiRequestModel,
    meshAiService: MeshAiService,
  ) {
    this.projectModel = projectModel;
    this.versionModel = versionModel;
    this.imageModel = imageModel;
    this.cadAssetModel = cadAssetModel;
    this.meshAiSettingsModel = meshAiSettingsModel;
    this.aiRequestModel = aiRequestModel;
    this.meshAiService = meshAiService;
    this.inFlightByUser = new Map<number, number>();
  }

  private async logMeshAttempt(
    userId: number,
    projectId: number,
    versionId: number | null,
    model: string,
    status: 'success' | 'error',
    errorMessage: string | null,
    durationMs: number,
  ): Promise<void> {
    try {
      await this.aiRequestModel.logMesh({
        userId,
        projectId,
        versionId,
        model,
        status,
        errorMessage,
        durationMs,
      });
    } catch {
      // Never let usage logging failures break generation responses or mask errors.
    }
  }

  getSettings = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      const userId = requireSessionUserId(req);
      const settings = await this.meshAiSettingsModel.getSummary(userId);
      res.status(200).json({ settings });
    } catch (err) {
      next(err);
    }
  };

  upsertSettings = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      const userId = requireSessionUserId(req);
      const input = parseUpsertInput(req);
      const settings = await this.meshAiSettingsModel.upsert(userId, input);
      res.status(200).json({ settings });
    } catch (err) {
      next(err);
    }
  };

  deleteKey = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      const userId = requireSessionUserId(req);
      const settings = await this.meshAiSettingsModel.deleteKey(userId);
      res.status(200).json({ settings });
    } catch (err) {
      next(err);
    }
  };

  testConnection = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      const userId = requireSessionUserId(req);
      const settings = await this.meshAiSettingsModel.getDecrypted(userId);
      if (settings === null) {
        throw new BadRequestError('Please configure your 3D mesh AI settings first');
      }

      const abortController = new AbortController();
      const onClose = (): void => {
        if (!res.writableEnded) {
          abortController.abort();
        }
      };
      res.on('close', onClose);
      try {
        const result = await this.meshAiService.testConnection({
          provider: settings.provider,
          baseUrl: settings.baseUrl,
          apiKey: settings.apiKey,
          signal: abortController.signal,
        });
        res.status(200).json({ ok: result.ok, message: result.message });
      } finally {
        res.off('close', onClose);
      }
    } catch (err) {
      next(err);
    }
  };

  generate = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      const userId = requireSessionUserId(req);
      const projectId = parsePositiveIntId(req.params.projectId, 'Project');
      const project = await this.projectModel.getOwned(projectId, userId);
      const input = parseGenerateInput(req);

      const settings = await this.meshAiSettingsModel.getDecrypted(userId);
      if (settings === null) {
        throw new BadRequestError('Please configure your 3D mesh AI settings first');
      }
      if (
        (settings.provider === 'meshy' || settings.provider === 'tripo') &&
        (settings.apiKey === null || settings.apiKey.trim().length === 0)
      ) {
        const label = settings.provider === 'meshy' ? 'Meshy' : 'Tripo3D';
        throw new BadRequestError(`Please save an API key for ${label} in AI Settings first`);
      }

      let referenceImage: MeshReferenceImage | null = null;
      let referenceImageFilename: string | null = null;
      if (input.referenceImageId !== null) {
        const loaded = await this.imageModel.getForProjectByIds(projectId, [
          input.referenceImageId,
        ]);
        const image = loaded[0];
        if (image.data.byteLength > MAX_REFERENCE_IMAGE_BYTES) {
          throw new PayloadTooLargeError('Reference image must not exceed 2 MB');
        }
        referenceImage = {
          mimeType: image.mimeType,
          data: image.data,
          dataUrl: `data:${image.mimeType};base64,${image.data.toString('base64')}`,
        };
        referenceImageFilename = image.originalFilename;
      }

      const baseVersionId = project.latestVersion.versionId;
      const promptLabel =
        input.prompt.length > 0 ? input.prompt : 'Organic 3D mesh from reference image';

      const currentInFlight = this.inFlightByUser.get(userId);
      const activeCount = currentInFlight === undefined ? 0 : currentInFlight;
      if (activeCount >= MAX_CONCURRENT_MESH_AI_PER_USER) {
        throw new TooManyRequestsError(
          'Too many concurrent 3D mesh generations in progress; please wait for an active request to finish',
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
      const usageModel = formatMeshUsageModel(settings.provider, referenceImage !== null);
      try {
        if (settings.provider === 'self_hosted') {
          const stlBuffer = await this.meshAiService.generateSelfHostedStl({
            baseUrl: settings.baseUrl,
            apiKey: settings.apiKey,
            prompt: input.prompt,
            imageDataUrl: referenceImage === null ? null : referenceImage.dataUrl,
            signal: abortController.signal,
          });
          if (abortController.signal.aborted) {
            throw new UpstreamError('Mesh AI request was cancelled');
          }

          let validated: ReturnType<typeof validateCadBuffer>;
          try {
            validated = validateCadBuffer(stlBuffer, 'stl');
          } catch (err) {
            if (err instanceof BadRequestError) {
              throw new UpstreamError(
                `Self-hosted mesh server returned invalid STL: ${err.message}`,
              );
            }
            throw err;
          }

          const cadAsset = await this.cadAssetModel.create({
            projectId,
            originalFilename: buildMeshFilename(input.prompt, referenceImageFilename, 'stl'),
            sourceFormat: 'stl',
            storedFormat: validated.storedFormat,
            mimeType: validated.mimeType,
            triangleCount: validated.triangleCount,
            bboxMinX: validated.bboxMinX,
            bboxMinY: validated.bboxMinY,
            bboxMinZ: validated.bboxMinZ,
            bboxMaxX: validated.bboxMaxX,
            bboxMaxY: validated.bboxMaxY,
            bboxMaxZ: validated.bboxMaxZ,
            sizeX: validated.sizeX,
            sizeY: validated.sizeY,
            sizeZ: validated.sizeZ,
            data: stlBuffer,
          });

          let version: VersionDetail;
          try {
            version = await this.versionModel.create({
              projectId,
              parentVersionId: baseVersionId,
              scadCode: buildSelfHostedScadCode(cadAsset.cadAssetId),
              source: 'ai',
              prompt: promptLabel,
              referenceImageIds: input.referenceImageId !== null ? [input.referenceImageId] : [],
            });
          } catch (err) {
            try {
              await this.cadAssetModel.deleteById(cadAsset.cadAssetId);
            } catch {
              // Preserve the original version-creation error even if cleanup fails.
            }
            throw err;
          }

          await this.logMeshAttempt(
            userId,
            projectId,
            version.versionId,
            usageModel,
            'success',
            null,
            Date.now() - startMs,
          );

          res.status(201).json({
            kind: 'version',
            version,
            cadAsset,
          });
          return;
        }

        const remoteResult = await this.meshAiService.generateRemoteGlb({
          provider: settings.provider,
          baseUrl: settings.baseUrl,
          apiKey: settings.apiKey,
          prompt: input.prompt,
          referenceImage,
          signal: abortController.signal,
        });
        if (abortController.signal.aborted) {
          throw new UpstreamError('Mesh AI request was cancelled');
        }

        await this.logMeshAttempt(
          userId,
          projectId,
          null,
          usageModel,
          'success',
          null,
          Date.now() - startMs,
        );

        res.status(200).json({
          kind: 'glb',
          filename: buildMeshFilename(input.prompt, referenceImageFilename, 'glb'),
          glbBase64: remoteResult.glbBuffer.toString('base64'),
          promptLabel,
          provider: remoteResult.provider,
        });
      } catch (err) {
        const rawErrorMessage =
          err instanceof Error ? err.message : 'Organic 3D mesh generation failed';
        const redactedErrorMessage = redactSecret(rawErrorMessage, settings.apiKey);
        await this.logMeshAttempt(
          userId,
          projectId,
          null,
          usageModel,
          'error',
          redactedErrorMessage,
          Date.now() - startMs,
        );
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
