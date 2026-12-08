import type { Pool, PoolClient } from 'pg';
import { ConflictError, PayloadTooLargeError } from '../errors';

type Queryable = Pool | PoolClient;

export interface StorageQuotas {
  maxProjectsPerUser: number;
  maxVersionsPerProject: number;
  maxImagesPerProject: number;
  maxCadAssetsPerProject: number;
  maxUserStorageBytes: number;
}

export const DEFAULT_STORAGE_QUOTAS: StorageQuotas = {
  maxProjectsPerUser: 50,
  maxVersionsPerProject: 200,
  maxImagesPerProject: 50,
  maxCadAssetsPerProject: 30,
  maxUserStorageBytes: 250 * 1024 * 1024,
};

export async function getUserStorageBytes(db: Queryable, userId: number): Promise<number> {
  const result = await db.query<{ image_bytes: string; cad_bytes: string }>(
    `SELECT
       COALESCE(
         (SELECT SUM(octet_length(i.data))
          FROM images i
          JOIN projects p ON p.project_id = i.project_id
          WHERE p.owner_user_id = $1),
         0
       ) AS image_bytes,
       COALESCE(
         (SELECT SUM(octet_length(ca.data) + COALESCE(octet_length(ca.thumbnail), 0))
          FROM cad_assets ca
          JOIN projects p ON p.project_id = ca.project_id
          WHERE p.owner_user_id = $1),
         0
       ) AS cad_bytes`,
    [userId],
  );
  if (result.rows.length === 0) {
    return 0;
  }
  return Number(result.rows[0].image_bytes) + Number(result.rows[0].cad_bytes);
}

export async function assertUserStorageQuota(
  db: Queryable,
  userId: number,
  additionalBytes: number,
  maxBytes: number,
): Promise<void> {
  const usedBytes = await getUserStorageBytes(db, userId);
  if (usedBytes + additionalBytes > maxBytes) {
    throw new PayloadTooLargeError('Account storage quota exceeded');
  }
}

export async function assertProjectCountQuota(
  db: Queryable,
  userId: number,
  maxProjects: number,
): Promise<void> {
  const result = await db.query<{ count: string }>(
    'SELECT COUNT(*) AS count FROM projects WHERE owner_user_id = $1',
    [userId],
  );
  if (Number(result.rows[0].count) >= maxProjects) {
    throw new ConflictError(`Project limit reached (maximum ${maxProjects} projects per account)`);
  }
}
