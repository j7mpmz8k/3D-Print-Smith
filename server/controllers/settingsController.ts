import type { NextFunction, Request, Response } from 'express';
import { BadRequestError } from '../errors';
import { AiRequestModel, type AiRequestKind } from '../models/aiRequestModel';
import { AiSettingsModel, type UpsertAiSettingsInput } from '../models/aiSettingsModel';
import { AiService } from '../services/aiService';
import { requireSessionUserId } from './requestHelpers';

function parseUpsertInput(req: Request): UpsertAiSettingsInput {
  const body = req.body as Record<string, unknown> | undefined;
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new BadRequestError('Request body must be a JSON object');
  }
  if (typeof body.baseUrl !== 'string' || typeof body.model !== 'string') {
    throw new BadRequestError('baseUrl and model are required');
  }

  let apiKey = '';
  if (body.apiKey !== undefined && body.apiKey !== null) {
    if (typeof body.apiKey !== 'string') {
      throw new BadRequestError('apiKey must be a string');
    }
    apiKey = body.apiKey;
  }

  return {
    baseUrl: body.baseUrl,
    model: body.model,
    apiKey,
  };
}

function parseUsageKind(raw: unknown): AiRequestKind {
  if (raw === undefined) {
    return 'llm';
  }
  if (typeof raw !== 'string') {
    throw new BadRequestError('kind must be llm or mesh');
  }
  switch (raw) {
    case 'llm':
      return 'llm';
    case 'mesh':
      return 'mesh';
    default:
      throw new BadRequestError('kind must be llm or mesh');
  }
}

export class SettingsController {
  private aiSettingsModel: AiSettingsModel;
  private aiRequestModel: AiRequestModel;
  private aiService: AiService;

  constructor(
    aiSettingsModel: AiSettingsModel,
    aiRequestModel: AiRequestModel,
    aiService: AiService,
  ) {
    this.aiSettingsModel = aiSettingsModel;
    this.aiRequestModel = aiRequestModel;
    this.aiService = aiService;
  }

  get = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      const userId = requireSessionUserId(req);
      const settings = await this.aiSettingsModel.getSummary(userId);
      res.status(200).json({ settings });
    } catch (err) {
      next(err);
    }
  };

  upsert = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      const userId = requireSessionUserId(req);
      const input = parseUpsertInput(req);
      const settings = await this.aiSettingsModel.upsert(userId, input);
      res.status(200).json({ settings });
    } catch (err) {
      next(err);
    }
  };

  deleteKey = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      const userId = requireSessionUserId(req);
      const settings = await this.aiSettingsModel.deleteKey(userId);
      res.status(200).json({ settings });
    } catch (err) {
      next(err);
    }
  };

  testConnection = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      const userId = requireSessionUserId(req);
      const settings = await this.aiSettingsModel.getDecrypted(userId);
      if (settings === null) {
        throw new BadRequestError('Please configure your AI settings first');
      }

      const abortController = new AbortController();
      const onClose = (): void => {
        if (!res.writableEnded) {
          abortController.abort();
        }
      };
      res.on('close', onClose);
      try {
        const result = await this.aiService.testConnection({
          baseUrl: settings.baseUrl,
          model: settings.model,
          apiKey: settings.apiKey,
          signal: abortController.signal,
        });
        res.status(200).json({ result });
      } finally {
        res.off('close', onClose);
      }
    } catch (err) {
      next(err);
    }
  };

  listModels = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      const userId = requireSessionUserId(req);
      const settings = await this.aiSettingsModel.getDecrypted(userId);
      if (settings === null) {
        throw new BadRequestError('Please configure your AI settings first');
      }

      const abortController = new AbortController();
      const onClose = (): void => {
        if (!res.writableEnded) {
          abortController.abort();
        }
      };
      res.on('close', onClose);
      try {
        const models = await this.aiService.listModels({
          baseUrl: settings.baseUrl,
          apiKey: settings.apiKey,
          signal: abortController.signal,
        });
        res.status(200).json({ models });
      } finally {
        res.off('close', onClose);
      }
    } catch (err) {
      next(err);
    }
  };

  getUsage = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      const userId = requireSessionUserId(req);
      const requestKind = parseUsageKind(req.query.kind);
      const usage = await this.aiRequestModel.getUsageSummary(userId, requestKind);
      res.status(200).json({ usage });
    } catch (err) {
      next(err);
    }
  };
}
