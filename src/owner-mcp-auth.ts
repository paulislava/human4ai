import { timingSafeEqual } from 'node:crypto';
import type { Request } from 'express';

export function readOwnerMcpToken(value: string | undefined, roleTokens: (string | undefined)[]): Buffer | undefined {
  if (!value) return undefined;
  if (value.length !== 64 || /[^0-9a-f]/.test(value) || roleTokens.some(token => token === value)) {
    throw new Error('Некорректная конфигурация HUMAN4AI_OWNER_MCP_TOKEN');
  }
  return Buffer.from(value);
}

export function hasOwnerMcpBearer(req: Request, token?: Buffer): boolean {
  if (!token) return false;
  const header = req.get('Authorization');
  if (!header || header.length !== token.length + 7 || header.slice(0, 7).toLowerCase() !== 'bearer ') {
    return false;
  }
  const offered = Buffer.from(header.slice(7));
  return offered.length === token.length && timingSafeEqual(offered, token);
}
