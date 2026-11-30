import * as path from 'path';
import * as fs from 'fs';
import { ValidationPipe } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import helmet from 'helmet';
import { AppModule } from './app.module';
import { HttpExceptionFilter } from './common/filters/http-exception.filter';
import { TransformInterceptor } from './common/interceptors/transform.interceptor';

import { json, urlencoded } from 'express';

async function bootstrap() {
  const app = await NestFactory.create(AppModule, {
    rawBody: true,
    bodyParser: false,
  });

  app.use(
    json({
      limit: '10mb',
      verify: (req: any, _res, buf) => {
        req.rawBody = buf;
      },
    }),
  );
  app.use(urlencoded({ extended: true, limit: '10mb' }));

  const expressApp = app.getHttpAdapter().getInstance();
  expressApp.set('trust proxy', 1);

  // Universal foolproof CORS & OPTIONS preflight handler for webapp and all subdomains
  expressApp.use((req: any, res: any, next: any) => {
    const origin = req.headers.origin;
    if (
      origin &&
      (/^https?:\/\/([a-z0-9-]+\.)*hrsjm\.org(:\d+)?$/i.test(origin) ||
        /^https?:\/\/(localhost|127\.0\.0\.1|187\.126\.121\.157)(:\d+)?$/.test(origin))
    ) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Access-Control-Allow-Credentials', 'true');
      res.setHeader(
        'Access-Control-Allow-Methods',
        'GET,HEAD,PUT,PATCH,POST,DELETE,OPTIONS',
      );
      res.setHeader(
        'Access-Control-Allow-Headers',
        'Content-Type, Authorization, Accept, Origin, X-Requested-With, x-idempotency-key, x-webhook-timestamp, x-webhook-signature',
      );
    }

    if (req.method === 'OPTIONS') {
      return res.status(204).end();
    }
    next();
  });

  // Health / verification endpoint for CORS & deployment version
  expressApp.get('/api/v1/cors-check', (req: any, res: any) => {
    res.json({ ok: true, version: 'cors-fixed-v2', timestamp: new Date().toISOString() });
  });

  // Statically serve uploads folder for application documents & profile photos with recursive smart resolution
  const expressStatic = require('express');
  const uploadsDir = path.resolve(process.cwd(), 'uploads');
  const uploadsStatic = expressStatic.static(uploadsDir);

  function findFileRecursively(dir: string, targetFile: string): string | null {
    try {
      if (!fs.existsSync(dir)) return null;
      const entries = fs.readdirSync(dir, { withFileTypes: true });
      const lowerTarget = targetFile.toLowerCase();
      for (const entry of entries) {
        const fullPath = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          const found = findFileRecursively(fullPath, targetFile);
          if (found) return found;
        } else if (entry.isFile()) {
          const lowerName = entry.name.toLowerCase();
          if (
            lowerName === lowerTarget ||
            lowerName.endsWith(`_${lowerTarget}`) ||
            lowerName.endsWith(`-${lowerTarget}`)
          ) {
            return fullPath;
          }
        }
      }
    } catch {}
    return null;
  }

  const smartUploadsMiddleware = (req: any, res: any, next: any) => {
    const rawPath = decodeURIComponent(req.path || '');
    const requestedFile = path.basename(rawPath);
    if (!requestedFile || requestedFile === '/' || requestedFile === '.') {
      return next();
    }

    // 1. Direct path relative to uploadsDir (handles /applications/.../file.jpg)
    const directRelPath = rawPath.replace(/^\/+/, '');
    const directPath = path.resolve(uploadsDir, directRelPath);

    // Enforce strict directory boundary: directPath MUST reside within uploadsDir
    if (!directPath.startsWith(uploadsDir + path.sep) && directPath !== uploadsDir) {
      return res.status(403).json({
        statusCode: 403,
        message: 'Access denied: invalid file path traversal',
        code: 'FORBIDDEN_PATH_TRAVERSAL',
      });
    }

    // Protect sensitive citizen verification documents (Aadhaar, handwritten complaint copies, ID proofs)
    const lowerRel = directRelPath.toLowerCase();
    const isSensitiveDoc =
      lowerRel.includes('aadhaar') ||
      lowerRel.includes('handwritten') ||
      lowerRel.includes('id_proof') ||
      lowerRel.includes('id-proof');

    if (isSensitiveDoc && !req.headers.authorization) {
      return res.status(401).json({
        statusCode: 401,
        message: 'Authentication required to view citizen verification documents',
        code: 'UNAUTHORIZED_DOCUMENT_ACCESS',
      });
    }

    if (fs.existsSync(directPath) && !fs.statSync(directPath).isDirectory()) {
      return res.sendFile(directPath);
    }

    // 2. Direct path by requested filename directly in uploadsDir
    const flatPath = path.resolve(uploadsDir, requestedFile);
    if (
      flatPath.startsWith(uploadsDir + path.sep) &&
      fs.existsSync(flatPath) &&
      !fs.statSync(flatPath).isDirectory()
    ) {
      return res.sendFile(flatPath);
    }

    // 3. Search recursively inside uploadsDir (e.g. inside uploads/applications/<folder>/)
    // Only search recursively for public non-sensitive assets
    if (!isSensitiveDoc) {
      const foundPath = findFileRecursively(uploadsDir, requestedFile);
      if (
        foundPath &&
        foundPath.startsWith(uploadsDir + path.sep) &&
        fs.existsSync(foundPath) &&
        !fs.statSync(foundPath).isDirectory()
      ) {
        return res.sendFile(foundPath);
      }
    }

    uploadsStatic(req, res, next);
  };

  expressApp.use('/api/v1/uploads', smartUploadsMiddleware);
  expressApp.use('/uploads', smartUploadsMiddleware);
  // Dedicated responsive Reset Password webpage served at root path
  expressApp.get('/reset-password', (req: any, res: any) => {
    const token = (req.query.token as string) || '';
    const { getResetPasswordPageHtml } = require('./modules/auth/services/reset-password-page.template');
    res.setHeader('Content-Type', 'text/html');
    return res.send(getResetPasswordPageHtml(token));
  });


  app.setGlobalPrefix('api/v1');

  // Security headers via Helmet
  app.use(
    helmet({
      crossOriginResourcePolicy: { policy: 'cross-origin' },
      contentSecurityPolicy: false,
    }),
  );

  // Environment-aware, origin-restricted CORS
  const isProduction =
    (process.env.APP_ENV ?? process.env.NODE_ENV ?? 'development').toLowerCase() ===
    'production';

  const defaultDevOrigins = [
    'http://localhost:3000',
    'http://localhost:4000',
    'http://localhost:5173',
    'http://localhost:8081',
    'http://localhost:8082',
    'http://localhost:8089',
    'http://127.0.0.1:3000',
    'http://127.0.0.1:4000',
    'http://127.0.0.1:5173',
    'http://127.0.0.1:8081',
    'http://127.0.0.1:8082',
    'http://127.0.0.1:8089',
  ];

  const defaultProductionOrigins = [
    'https://hrsjm.org',
    'https://www.hrsjm.org',
    'https://webapp.hrsjm.org',
  ];

  const configuredOrigins = process.env.CORS_ORIGINS
    ? process.env.CORS_ORIGINS.split(',')
        .map((o) => o.trim())
        .filter(Boolean)
    : [];

  const allowedOrigins =
    configuredOrigins.length > 0
      ? configuredOrigins
      : isProduction
        ? defaultProductionOrigins
        : defaultDevOrigins;

  app.enableCors({
    origin: (origin: string | undefined, callback: (err: Error | null, allow?: boolean) => void) => {
      // Allow requests with no origin (e.g. Android native app, curl, server-to-server)
      if (!origin) {
        return callback(null, true);
      }

      // Allow requests from localhost, 127.0.0.1, or VPS IP on any port
      if (/^https?:\/\/(localhost|127\.0\.0\.1|194\.164\.151\.17|187\.126\.121\.157)(:\d+)?$/.test(origin)) {
        return callback(null, true);
      }

      // Allow hrsjm.org and all subdomains (webapp.hrsjm.org, www.hrsjm.org, etc.)
      if (/^https?:\/\/([a-z0-9-]+\.)*hrsjm\.org(:\d+)?$/i.test(origin)) {
        return callback(null, true);
      }

      const isAllowed = allowedOrigins.some((allowed) => {
        if (allowed === '*') return true;
        if (allowed.startsWith('*.')) {
          const suffix = allowed.slice(1); // e.g. .hrsjm.org
          return origin.endsWith(suffix);
        }
        return origin === allowed;
      });

      if (isAllowed) {
        callback(null, true);
      } else {
        callback(null, false);
      }
    },
    credentials: true,
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS', 'HEAD'],
    allowedHeaders: [
      'Content-Type',
      'Authorization',
      'Accept',
      'Origin',
      'X-Requested-With',
      'x-idempotency-key',
      'x-webhook-timestamp',
      'x-webhook-signature',
    ],
  });

  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: true,
      transform: true,
    }),
  );
  app.useGlobalFilters(new HttpExceptionFilter());
  app.useGlobalInterceptors(new TransformInterceptor());

  // Swagger Documentation: enabled in development, disabled in production unless SWAGGER_ENABLED=true
  const swaggerEnabled =
    process.env.SWAGGER_ENABLED === 'true' || !isProduction;

  if (swaggerEnabled) {
    const swaggerConfig = new DocumentBuilder()
      .setTitle('HRSJM Backend API')
      .setDescription(
        'HRSJM Digital Membership & Donation Platform — REST API (core backend + financial engine)',
      )
      .setVersion('1.0')
      .addBearerAuth()
      .build();
    const document = SwaggerModule.createDocument(app, swaggerConfig);
    SwaggerModule.setup('docs', app, document);
  }

  const port = Number(process.env.APP_PORT ?? 3000);
  await app.listen(port, '0.0.0.0');
  console.log(
    `HRSJM API running at http://localhost:${port}/api/v1 — Swagger: ${
      swaggerEnabled ? `http://localhost:${port}/docs` : 'disabled'
    }`,
  );
}

bootstrap();
