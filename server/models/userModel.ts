import bcrypt from 'bcrypt';
import type { Pool } from 'pg';
import { BadRequestError, ConflictError, UnauthorizedError } from '../errors';

const BCRYPT_COST = 12;

export interface User {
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

export class UserModel {
  private pool: Pool;

  constructor(pool: Pool) {
    this.pool = pool;
  }

  async createUser(username: string, password: string): Promise<User> {
    const trimmedUsername = username.trim();
    if (trimmedUsername.length < 3 || trimmedUsername.length > 30) {
      throw new BadRequestError('Username must be between 3 and 30 characters');
    }
    if (password.length < 8) {
      throw new BadRequestError('Password must be at least 8 characters');
    }

    const existing = await this.pool.query<{ user_id: number }>(
      'SELECT user_id FROM users WHERE username = $1',
      [trimmedUsername],
    );
    if (existing.rows.length > 0) {
      throw new ConflictError('Username is already taken');
    }

    const passwordHash = await bcrypt.hash(password, BCRYPT_COST);
    const result = await this.pool.query<UserSummaryRow>(
      'INSERT INTO users (username, password_hash) VALUES ($1, $2) RETURNING user_id, username, created_at',
      [trimmedUsername, passwordHash],
    );
    return toUser(result.rows[0]);
  }

  async authenticate(username: string, password: string): Promise<User> {
    const trimmedUsername = username.trim();
    if (trimmedUsername.length === 0 || password.length === 0) {
      throw new UnauthorizedError('Invalid username or password');
    }

    const result = await this.pool.query<UserAuthRow>(
      'SELECT user_id, username, password_hash, created_at FROM users WHERE username = $1',
      [trimmedUsername],
    );
    if (result.rows.length === 0) {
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
