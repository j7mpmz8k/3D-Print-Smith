import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, it } from 'node:test';
import type { Express } from 'express';
import type { Pool } from 'pg';
import request from 'supertest';
import { createTestApp, resetDatabase, setupTestDatabase } from './testDatabase';

const VALID_PASSWORD = 'lithophane-1';
const TOO_LONG_USERNAME = 'a'.repeat(31);

function sessionCookieFrom(response: request.Response): string {
  const cookies = response.get('Set-Cookie');
  if (cookies === undefined) {
    throw new Error('expected the response to set a cookie');
  }
  const sessionCookie = cookies.find((cookie) => cookie.startsWith('connect.sid='));
  if (sessionCookie === undefined) {
    throw new Error('expected a connect.sid session cookie');
  }
  return sessionCookie;
}

describe('auth API', () => {
  let pool: Pool;
  let app: Express;

  before(async () => {
    pool = await setupTestDatabase();
    app = createTestApp(pool);
  });

  beforeEach(async () => {
    await resetDatabase(pool);
  });

  after(async () => {
    await pool.end();
  });

  it('signup returns 201 with the created user and no secrets, then me returns that user', async () => {
    const agent = request.agent(app);
    const response = await agent
      .post('/api/auth/signup')
      .send({ username: 'alice', password: VALID_PASSWORD });

    assert.equal(response.status, 201);
    assert.deepEqual(Object.keys(response.body), ['user']);
    const user = response.body.user;
    assert.equal(typeof user.userId, 'number');
    assert.ok(user.userId > 0);
    assert.equal(user.username, 'alice');
    assert.equal(typeof user.createdAt, 'string');
    assert.ok(!Number.isNaN(Date.parse(user.createdAt)));
    assert.deepEqual(Object.keys(user).sort(), ['createdAt', 'userId', 'username']);
    assert.equal('password' in user, false);
    assert.equal('password_hash' in user, false);

    const me = await agent.get('/api/auth/me');
    assert.equal(me.status, 200);
    assert.deepEqual(me.body, { user });
  });

  it('signup trims the username before storing it', async () => {
    const response = await request(app)
      .post('/api/auth/signup')
      .send({ username: '  alice  ', password: VALID_PASSWORD });

    assert.equal(response.status, 201);
    assert.equal(response.body.user.username, 'alice');

    // The padded username was stored trimmed, so the bare name now collides.
    const duplicate = await request(app)
      .post('/api/auth/signup')
      .send({ username: 'alice', password: VALID_PASSWORD });
    assert.equal(duplicate.status, 409);
  });

  it('signup with a duplicate username returns 409 with an error message', async () => {
    const first = await request(app)
      .post('/api/auth/signup')
      .send({ username: 'alice', password: VALID_PASSWORD });
    assert.equal(first.status, 201);

    const second = await request(app)
      .post('/api/auth/signup')
      .send({ username: 'alice', password: 'another-pass-1' });

    assert.equal(second.status, 409);
    assert.deepEqual(Object.keys(second.body), ['error']);
    assert.equal(typeof second.body.error, 'string');
    assert.ok(second.body.error.length > 0);
  });

  it('signup rejects invalid payloads with 400 and an error message', async () => {
    const invalidPayloads = [
      { username: 'ab', password: VALID_PASSWORD },
      { username: TOO_LONG_USERNAME, password: VALID_PASSWORD },
      { username: 'alice', password: 'short' },
      { password: VALID_PASSWORD },
      { username: 'alice' },
      { username: 42, password: VALID_PASSWORD },
      { username: 'alice', password: true },
      {},
    ];

    for (const [index, payload] of invalidPayloads.entries()) {
      const response = await request(app).post('/api/auth/signup').send(payload);
      assert.equal(response.status, 400, `payload at index ${index} should be rejected with 400`);
      assert.equal(
        typeof response.body.error,
        'string',
        `payload at index ${index} should carry an error message`,
      );
    }
  });

  it('login with correct credentials returns the user and starts a session', async () => {
    await request(app)
      .post('/api/auth/signup')
      .send({ username: 'alice', password: VALID_PASSWORD });

    const agent = request.agent(app);
    const login = await agent
      .post('/api/auth/login')
      .send({ username: 'alice', password: VALID_PASSWORD });

    assert.equal(login.status, 200);
    assert.deepEqual(Object.keys(login.body), ['user']);
    assert.equal(login.body.user.username, 'alice');

    const me = await agent.get('/api/auth/me');
    assert.equal(me.status, 200);
    assert.deepEqual(me.body, { user: login.body.user });
  });

  it('login failures reveal no user enumeration', async () => {
    await request(app)
      .post('/api/auth/signup')
      .send({ username: 'alice', password: VALID_PASSWORD });

    const wrongPassword = await request(app)
      .post('/api/auth/login')
      .send({ username: 'alice', password: 'definitely-wrong' });
    const unknownUser = await request(app)
      .post('/api/auth/login')
      .send({ username: 'nobody-here', password: VALID_PASSWORD });

    assert.equal(wrongPassword.status, 401);
    assert.equal(unknownUser.status, 401);
    assert.deepEqual(Object.keys(wrongPassword.body), ['error']);
    assert.deepEqual(Object.keys(unknownUser.body), ['error']);
    assert.equal(typeof wrongPassword.body.error, 'string');
    assert.ok(wrongPassword.body.error.length > 0);
    assert.equal(unknownUser.body.error, wrongPassword.body.error);
  });

  it('me without a session reports no user', async () => {
    const response = await request(app).get('/api/auth/me');

    assert.equal(response.status, 200);
    assert.deepEqual(response.body, { user: null });
  });

  it('logout without a session requires authentication', async () => {
    const response = await request(app).post('/api/auth/logout');

    assert.equal(response.status, 401);
    assert.deepEqual(Object.keys(response.body), ['error']);
  });

  it('logout destroys the session on the same agent', async () => {
    const agent = request.agent(app);
    await agent.post('/api/auth/signup').send({ username: 'alice', password: VALID_PASSWORD });

    const logout = await agent.post('/api/auth/logout');
    assert.equal(logout.status, 200);

    const me = await agent.get('/api/auth/me');
    assert.equal(me.status, 200);
    assert.deepEqual(me.body, { user: null });
  });

  it('unknown API routes return 404 JSON with an error message', async () => {
    const response = await request(app).get('/api/does-not-exist');

    assert.equal(response.status, 404);
    assert.match(response.headers['content-type'], /^application\/json/);
    assert.deepEqual(response.body, { error: 'Not found' });
  });

  it('the session cookie is HttpOnly and SameSite=Lax', async () => {
    const response = await request(app)
      .post('/api/auth/signup')
      .send({ username: 'alice', password: VALID_PASSWORD });

    assert.equal(response.status, 201);
    const sessionCookie = sessionCookieFrom(response);
    assert.ok(sessionCookie.includes('HttpOnly'));
    assert.ok(sessionCookie.includes('SameSite=Lax'));
  });
});
