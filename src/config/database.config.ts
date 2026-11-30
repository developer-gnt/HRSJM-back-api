import { registerAs } from '@nestjs/config';
import { TypeOrmModuleOptions } from '@nestjs/typeorm';
import * as fs from 'fs';
import { SnakeNamingStrategy } from './snake-naming.strategy';

export interface DatabaseSslOptions {
  rejectUnauthorized: boolean;
  ca?: string;
}

export function getDatabaseHost(env: Record<string, string | undefined> = process.env): string {
  const isProduction =
    (env.APP_ENV ?? env.NODE_ENV ?? 'development').toLowerCase() === 'production';

  if (isProduction && env.DATABASE_HOST_PROD?.trim()) {
    return env.DATABASE_HOST_PROD.trim();
  }
  if (!isProduction && env.DATABASE_HOST_LOCAL?.trim()) {
    return env.DATABASE_HOST_LOCAL.trim();
  }

  if (
    env.DATABASE_HOST?.trim() &&
    env.DATABASE_HOST.trim() !== 'localhost' &&
    env.DATABASE_HOST.trim() !== '127.0.0.1'
  ) {
    return env.DATABASE_HOST.trim();
  }

  return isProduction ? (env.DATABASE_HOST?.trim() || '187.126.121.157') : '194.164.151.17';
}

export function getDatabaseSslConfig(
  env: Record<string, string | undefined> = process.env,
): boolean | DatabaseSslOptions {
  const sslExplicitlyFalse = env.DATABASE_SSL === 'false';
  const sslRequested = env.DATABASE_SSL === 'true';

  if (sslExplicitlyFalse) {
    return false;
  }

  const isProduction =
    (env.APP_ENV ?? env.NODE_ENV ?? 'development').toLowerCase() === 'production';

  const host = getDatabaseHost(env).toLowerCase().trim();
  const isLocalhost = host === 'localhost' || host === '127.0.0.1';

  // In non-production, SSL is disabled unless explicitly requested
  if (!sslRequested && !isProduction) {
    return false;
  }

  if (isLocalhost && !sslRequested) {
    return false;
  }

  // When SSL is enabled:
  if (isProduction && env.DATABASE_SSL_REJECT_UNAUTHORIZED === 'false') {
    throw new Error('DATABASE_SSL_REJECT_UNAUTHORIZED cannot be set to false in production');
  }

  const rejectUnauthorized = isProduction
    ? true
    : env.DATABASE_SSL_REJECT_UNAUTHORIZED !== 'false' && !isLocalhost;

  const sslOptions: DatabaseSslOptions = {
    rejectUnauthorized,
  };

  if (env.DATABASE_CA_CERT) {
    sslOptions.ca = env.DATABASE_CA_CERT;
  } else if (env.DATABASE_CA_PATH) {
    if (fs.existsSync(env.DATABASE_CA_PATH)) {
      sslOptions.ca = fs.readFileSync(env.DATABASE_CA_PATH, 'utf8');
    } else {
      throw new Error(`Database CA certificate file not found: ${env.DATABASE_CA_PATH}`);
    }
  }

  return sslOptions;
}

export default registerAs(
  'database',
  (): TypeOrmModuleOptions => ({
    type: 'postgres',
    host: getDatabaseHost(process.env),
    port: Number(process.env.DATABASE_PORT ?? 5432),
    database: process.env.DATABASE_NAME ?? 'hrsjm',
    username: process.env.DATABASE_USER ?? 'postgres',
    password: process.env.DATABASE_PASSWORD ?? '',
    namingStrategy: new SnakeNamingStrategy(),
    synchronize: false,
    autoLoadEntities: true,
    migrationsRun: false,
    logging: process.env.DATABASE_LOGGING === 'true',
    ssl: getDatabaseSslConfig(process.env),
  }),
);
