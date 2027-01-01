import type { ConfigService } from '@nestjs/config';

/** Values printed in this public repository: anyone can sign a valid login token with them. */
const PUBLIC_SECRETS = [
  'your-secret-key-change-in-production',
  'replace-with-strong-secret',
  'your_jwt_secret_here',
];

export function requireJwtSecret(configService: ConfigService): string {
  const secret = configService.get<string>('JWT_SECRET');
  if (!secret?.trim() || PUBLIC_SECRETS.includes(secret.trim())) {
    throw new Error('JWT_SECRET is missing or is a public example. Set a long random value.');
  }
  return secret;
}
