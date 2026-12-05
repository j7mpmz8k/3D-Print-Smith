import { requestJson } from './httpClient';

export interface User {
  userId: number;
  username: string;
  createdAt: string;
}

interface AuthResponse {
  user: User;
}

interface MeResponse {
  user: User | null;
}

export const authApi = {
  async me(): Promise<User | null> {
    const response = await requestJson<MeResponse>('/api/auth/me', {});
    return response.user;
  },

  async signup(username: string, password: string): Promise<User> {
    const response = await requestJson<AuthResponse>('/api/auth/signup', {
      method: 'POST',
      body: JSON.stringify({ username: username.trim(), password }),
    });
    return response.user;
  },

  async login(username: string, password: string): Promise<User> {
    const response = await requestJson<AuthResponse>('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify({ username: username.trim(), password }),
    });
    return response.user;
  },

  async logout(): Promise<void> {
    await requestJson<void>('/api/auth/logout', { method: 'POST' });
  },
};
