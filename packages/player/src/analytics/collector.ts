/**
 * Delivery to a collector named by the catalog's `connectionURI`: who may be dialed, and the
 * credentials the entry's `authInfo` carries.
 *
 * @see draft-ietf-moq-msf-02 §5.2.37, §5.2.42, §13.6
 * @see draft-marzot-moq-analytics, Catalog-Directed Delivery
 * @module
 */

import { catToken } from '@openmoq/webtransport';
import type { AuthorizationToken } from '@openmoq/webtransport';

/** Whether `uri` names the same host as `relayUrl`: the default policy for which collectors to dial. */
export function sameHostCollector(uri: string, relayUrl: string): boolean {
  try {
    return new URL(uri).hostname === new URL(relayUrl).hostname;
  } catch {
    return false;
  }
}

/**
 * Token bytes from a text value: `base64:` and `hex:` prefixes decode, any other text is its
 * UTF-8 bytes (a JWT-style CAT is text).
 */
export function tokenBytes(value: string): Uint8Array {
  if (value.startsWith('hex:')) {
    const hex = value.slice(4);
    if (!/^(?:[0-9a-fA-F]{2})*$/.test(hex)) throw new Error('authInfo token: bad hex');
    return Uint8Array.from(hex.match(/../g) ?? [], (b) => parseInt(b, 16));
  }
  if (value.startsWith('base64:')) {
    const b64 = value.slice(7).replace(/-/g, '+').replace(/_/g, '/');
    const bin = atob(b64 + '='.repeat((4 - (b64.length % 4)) % 4));
    return Uint8Array.from(bin, (c) => c.charCodeAt(0));
  }
  return new TextEncoder().encode(value);
}

/** CAT tokens from `authInfo.cat` (a string or an array of strings); empty when none. */
export function collectorTokens(authInfo: Readonly<Record<string, unknown>> | undefined): AuthorizationToken[] {
  const cat = authInfo?.['cat'];
  const values = typeof cat === 'string' ? [cat] : Array.isArray(cat) ? cat.filter((v): v is string => typeof v === 'string') : [];
  return values.map((v) => catToken(tokenBytes(v)));
}
