// Runs in every jest worker before each test file (unit and e2e configs).
import {
  DEFAULT_TEST_DATABASE_URL,
  DEFAULT_TEST_REDIS_URL,
  runRedisUrl,
  workerDatabaseUrl,
} from './helpers/isolation';

// Set test environment variables
process.env.NODE_ENV = 'test';

// The database of this worker and the Redis database of this run, as
// test/global-setup.ts created them. TEST_DATABASE_URL is rewritten as well:
// the integration suites open their own PrismaClient on it.
const databaseUrl =
  workerDatabaseUrl() || process.env.TEST_DATABASE_URL || DEFAULT_TEST_DATABASE_URL;
const redisUrl = runRedisUrl() || process.env.TEST_REDIS_URL || DEFAULT_TEST_REDIS_URL;
process.env.TEST_DATABASE_URL = databaseUrl;
process.env.DATABASE_URL = databaseUrl;
process.env.TEST_REDIS_URL = redisUrl;
process.env.REDIS_URL = redisUrl;
process.env.JWT_SECRET = 'test-jwt-secret';
process.env.FRONTEND_URL = 'https://app.inite.ai';

// Increase timeout for e2e tests
jest.setTimeout(30000);
