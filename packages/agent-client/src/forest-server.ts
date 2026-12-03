import type { ForestServerToken } from '@forestadmin/forestadmin-client';

export const APPLICATION_SOURCE_HEADER = 'Forest-Application-Source';

export async function resolveServerToken(token: ForestServerToken): Promise<string> {
  return typeof token === 'function' ? token() : token;
}
