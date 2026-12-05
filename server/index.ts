import { createApp } from './app';
import { createPool } from './db';

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) {
  throw new Error('DATABASE_URL environment variable is required');
}

const sessionSecret = process.env.SESSION_SECRET;
if (!sessionSecret) {
  throw new Error('SESSION_SECRET environment variable is required');
}

const rawPort = process.env.PORT;
let port = 3000;
if (rawPort) {
  const parsed = Number(rawPort);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new Error(`Invalid PORT value: ${rawPort}`);
  }
  port = parsed;
}

const pool = createPool(databaseUrl);
const app = createApp({ pool, sessionSecret });

app.listen(port, () => {
  console.log(`PrintSmith server listening on port ${port}`);
});
