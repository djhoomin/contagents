import { createHmac, timingSafeEqual } from 'node:crypto';

export type ServiceRule = { methods: string[]; pathPrefix: string };
export type Claims = {
  run: string;
  provider: string;
  model: string;
  services: Record<string, ServiceRule[]>;
  exp: number; // milliseconds since the epoch
};

const mac = (secret: string, body: string) => createHmac('sha256', secret).update(body).digest();

export function sign(secret: string, claims: Claims): string {
  const body = Buffer.from(JSON.stringify(claims)).toString('base64url');
  return `${body}.${mac(secret, body).toString('base64url')}`;
}

export function verify(secret: string, token: string, now = Date.now()): Claims | null {
  const [body, sig, extra] = token.split('.');
  if (!body || !sig || extra !== undefined) return null;
  const given = Buffer.from(sig, 'base64url');
  const want = mac(secret, body);
  if (given.length !== want.length || !timingSafeEqual(given, want)) return null;
  const claims = JSON.parse(Buffer.from(body, 'base64url').toString()) as Claims;
  return claims.exp > now ? claims : null;
}

// "/repos/a" covers "/repos/a" and "/repos/a/x" but not "/repos/ab".
export const under = (path: string, prefix: string) =>
  path === prefix || path.startsWith(prefix.endsWith('/') ? prefix : `${prefix}/`);

// Refuses anything an upstream could normalise into a different path.
export const safePath = (path: string) =>
  path.startsWith('/') && !/[^\x21-\x7e]|[\\#;]|\/\/|%2[ef5]|%5c|%3b|%00/i.test(path) && !/\/\.{1,2}(\/|$)/.test(path);
