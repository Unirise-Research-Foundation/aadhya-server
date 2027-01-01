import { JwtModule } from '@nestjs/jwt';
import { AuthModule } from './auth.module';
import { JwtStrategy } from './jwt.strategy';

describe('JWT_SECRET', () => {
  const config = (secret?: string) => ({ get: () => secret }) as any;
  const jwtModule = Reflect.getMetadata('imports', AuthModule).find(
    (imported: any) => imported.module === JwtModule,
  );
  const { useFactory } = jwtModule.providers.find((provider: any) => provider.useFactory);

  it.each([
    undefined,
    '',
    '   ',
    'your-secret-key-change-in-production',
    'replace-with-strong-secret',
    'your_jwt_secret_here',
  ])('stops the server when it is %p', (secret) => {
    expect(() => new JwtStrategy(config(secret), {} as any)).toThrow(/JWT_SECRET/);
    expect(() => useFactory(config(secret))).toThrow(/JWT_SECRET/);
  });

  it('is used as given when it is private', () => {
    expect(() => new JwtStrategy(config('a-private-value'), {} as any)).not.toThrow();
    expect(useFactory(config('a-private-value')).secret).toBe('a-private-value');
  });
});
