import { NestFactory } from '@nestjs/core';
import { NestExpressApplication } from '@nestjs/platform-express';
import { ValidationPipe } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { AppModule } from './app.module';

async function bootstrap() {
  const app = await NestFactory.create<NestExpressApplication>(AppModule, {
    rawBody: true, // Needed for Razorpay webhook signature verification
  });

  // Trust upstream reverse proxy headers (Nginx, ALB, Cloudflare) for client IP resolution
  app.set('trust proxy', true);

  const configService = app.get(ConfigService);

  // Enable CORS
  // Enable CORS (Permissive for Development)
  app.enableCors({
    origin: true,
    methods: 'GET,HEAD,PUT,PATCH,POST,DELETE,OPTIONS',
    credentials: true,
    allowedHeaders: 'Content-Type, x-site-id, x-api-key, Accept, Authorization, X-Requested-With, Apollo-Require-Preflight, ngrok-skip-browser-warning',
  });

  // Set Global Prefix to match API Spec
  // app.setGlobalPrefix('api/');

  // Global validation pipe
  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: false,
      forbidNonWhitelisted: false,
      transform: true,
    }),
  );

  const port = configService.get('PORT') || 4040;
  await app.listen(port);

  console.log(`🚀 Visitor Intelligence API running on port ${port}/api/v1`);
}

bootstrap();
