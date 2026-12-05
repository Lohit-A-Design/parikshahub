// All configuration comes from environment variables, with defaults that work for local runs.
const env = (k: string, d: string) => process.env[k] ?? d;

export const config = {
  databaseUrl: env('DATABASE_URL', 'postgres://pariksha:pariksha@localhost:5432/pariksha'),
  redisUrl: env('REDIS_URL', 'redis://localhost:6379'),
  storageDriver: env('STORAGE_DRIVER', 's3') as 's3' | 'fs',
  s3Endpoint: env('S3_ENDPOINT', 'http://localhost:9000'),
  s3Key: env('S3_ACCESS_KEY', 'minioadmin'),
  s3Secret: env('S3_SECRET_KEY', 'minioadmin'),
  fsStorageDir: env('FS_STORAGE_DIR', './.data/objects'),
  tokenSecret: env('TOKEN_SECRET', 'dev-only-token-secret'),
  gatewaySecret: env('GATEWAY_SECRET', 'dev-only-gateway-secret'),
  adminPassword: env('ADMIN_PASSWORD', 'admin123'),
  hubPassword: env('HUB_PASSWORD', 'hub123'),
  publicUrl: env('PUBLIC_URL', 'http://localhost:8080'),
  urls: {
    applications: env('APPLICATIONS_URL', 'http://localhost:3001'),
    allocation: env('ALLOCATION_URL', 'http://localhost:3002'),
    scoring: env('SCORING_URL', 'http://localhost:3003'),
    simulators: env('SIMULATORS_URL', 'http://localhost:3009'),
  },
  port: Number(env('PORT', '3000')),
};
