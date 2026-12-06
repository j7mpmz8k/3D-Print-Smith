import bcrypt from 'bcrypt';
import type { Pool } from 'pg';
import { BadRequestError, ConflictError, UnauthorizedError } from '../errors';

const BCRYPT_COST = 12;
// Precomputed cost-12 hash compared on missing-user login attempts so failed
// lookups take the same bcrypt time as wrong-password lookups.
const DUMMY_BCRYPT_HASH = '$2b$12$fppIvvU0qk/AvJ1dDB1sbut4GN5AtJOQS5VBGSKESExREzkEvYZAe';

interface User {
  userId: number;
  username: string;
  createdAt: string;
}

interface UserSummaryRow {
  user_id: number;
  username: string;
  created_at: Date;
}

interface UserAuthRow extends UserSummaryRow {
  password_hash: string;
}

function toUser(row: UserSummaryRow): User {
  return {
    userId: row.user_id,
    username: row.username,
    createdAt: row.created_at.toISOString(),
  };
}

// UTF-16 surrogate halves never appear alone in valid text: a high surrogate
// must be followed by a low surrogate, and a low surrogate must follow one.
function isLoneSurrogateAt(value: string, index: number): boolean {
  const code = value.charCodeAt(index);
  if (code >= 0xd800 && code <= 0xdbff) {
    const next = index + 1 < value.length ? value.charCodeAt(index + 1) : 0;
    return next < 0xdc00 || next > 0xdfff;
  }
  if (code >= 0xdc00 && code <= 0xdfff) {
    const prev = index > 0 ? value.charCodeAt(index - 1) : 0;
    return prev < 0xd800 || prev > 0xdbff;
  }
  return false;
}

function containsForbiddenCharacter(username: string): boolean {
  for (const [index] of Array.from({ length: username.length }).entries()) {
    const code = username.charCodeAt(index);
    const isControl = code <= 0x1f || code === 0x7f || (code >= 0x80 && code <= 0x9f);
    const isZeroWidth = (code >= 0x200b && code <= 0x200d) || code === 0xfeff;
    if (isControl || isZeroWidth || isLoneSurrogateAt(username, index)) {
      return true;
    }
  }
  return false;
}

function normalizeUsername(rawUsername: string): string {
  return rawUsername.normalize('NFC').trim();
}

function exceedsBcryptByteLimit(password: string): boolean {
  return Buffer.byteLength(password, 'utf8') > 72;
}

function isUniqueViolationError(err: unknown): boolean {
  if (typeof err !== 'object' || err === null || !('code' in err)) {
    return false;
  }
  return err.code === '23505';
}

export class UserModel {
  private pool: Pool;

  constructor(pool: Pool) {
    this.pool = pool;
  }

  async createUser(username: string, password: string): Promise<User> {
    const normalizedUsername = normalizeUsername(username);
    if (normalizedUsername.length < 3 || normalizedUsername.length > 30) {
      throw new BadRequestError('Username must be between 3 and 30 characters');
    }
    if (containsForbiddenCharacter(normalizedUsername)) {
      throw new BadRequestError('Username contains invalid characters');
    }
    if (password.length < 8) {
      throw new BadRequestError('Password must be at least 8 characters');
    }
    if (exceedsBcryptByteLimit(password)) {
      throw new BadRequestError('Password must be at most 72 bytes');
    }

    const existing = await this.pool.query<{ user_id: number }>(
      'SELECT user_id FROM users WHERE username = $1',
      [normalizedUsername],
    );
    if (existing.rows.length > 0) {
      throw new ConflictError('Username is already taken');
    }

    const passwordHash = await bcrypt.hash(password, BCRYPT_COST);
    try {
      const result = await this.pool.query<UserSummaryRow>(
        'INSERT INTO users (username, password_hash) VALUES ($1, $2) RETURNING user_id, username, created_at',
        [normalizedUsername, passwordHash],
      );
      return toUser(result.rows[0]);
    } catch (err) {
      if (isUniqueViolationError(err)) {
        throw new ConflictError('Username is already taken');
      }
      throw err;
    }
  }

  async authenticate(username: string, password: string): Promise<User> {
    const normalizedUsername = normalizeUsername(username);
    if (normalizedUsername.length === 0 || password.length === 0) {
      throw new UnauthorizedError('Invalid username or password');
    }
    if (containsForbiddenCharacter(normalizedUsername) || exceedsBcryptByteLimit(password)) {
      throw new UnauthorizedError('Invalid username or password');
    }

    const result = await this.pool.query<UserAuthRow>(
      'SELECT user_id, username, password_hash, created_at FROM users WHERE username = $1',
      [normalizedUsername],
    );
    if (result.rows.length === 0) {
      await bcrypt.compare(password, DUMMY_BCRYPT_HASH);
      throw new UnauthorizedError('Invalid username or password');
    }

    const row = result.rows[0];
    const matches = await bcrypt.compare(password, row.password_hash);
    if (!matches) {
      throw new UnauthorizedError('Invalid username or password');
    }

    return toUser(row);
  }

  async findById(userId: number): Promise<User | null> {
    const result = await this.pool.query<UserSummaryRow>(
      'SELECT user_id, username, created_at FROM users WHERE user_id = $1',
      [userId],
    );
    if (result.rows.length === 0) {
      return null;
    }
    return toUser(result.rows[0]);
  }
}
