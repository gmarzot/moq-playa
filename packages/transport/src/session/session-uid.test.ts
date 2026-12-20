/** SESSION_UID: the 64-bit ID a relay gives a session in its SETUP, on draft 18 and later. */
import { describe, it, expect } from 'vitest';
import { Session } from './session.js';
import { EndpointRole, SessionState } from './types.js';
import { createControlCodec } from '../control/codec.js';
import { SESSION_UID_OPTION, SetupParam } from '../control/parameters.js';
import { varint } from '../primitives/varint.js';
import type { ControlMessage } from '../control/messages.js';

/** A Setup Option type other than SESSION_UID's. */
const BYTES_OPTION = varint(0xa11c1d);
const UID = Uint8Array.from({ length: 16 }, (_, i) => i * 16 + 1);
const MAX_UINT64 = (1n << 64n) - 1n;
const hex = (bytes: Uint8Array | undefined): string | undefined =>
  bytes && Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');

type Options = ReadonlyArray<readonly [bigint, readonly unknown[]]>;

/** A client session that has read the relay's setup message carrying `options`, over the wire. */
function connect(draft: 16 | 18 | 22, options: Options): Session {
  const msg = (draft === 16
    ? { type: 'SERVER_SETUP', parameters: new Map([[SetupParam.MAX_REQUEST_ID, [varint(10)]], ...options] as never) }
    : { type: 'SETUP', setupOptions: new Map(options as never) }) as ControlMessage;
  const codec = createControlCodec(draft);
  const client = new Session(EndpointRole.CLIENT, draft);
  client.initiateSetup();
  const actions = client.handleControlMessage(codec.decode(codec.encode(msg), 0).message);
  expect(actions.filter((a) => a.type === 'close_connection')).toEqual([]);
  expect(client.state).toBe(SessionState.ESTABLISHED);
  return client;
}

describe.each([16, 18, 22] as const)('draft-%i SESSION_UID', (draft) => {
  it('is not read from a 16-byte option', () => {
    expect(connect(draft, [[BYTES_OPTION, [UID]]]).sessionUid).toBeUndefined();
  });

  it('is not sent by a client', () => {
    const actions = new Session(EndpointRole.CLIENT, draft).initiateSetup();
    const msg = (actions[0] as unknown as { message: { parameters?: Map<bigint, unknown>; setupOptions?: Map<bigint, unknown> } }).message;
    const keys = [...(msg.parameters ?? msg.setupOptions)!.keys()];
    expect(keys).not.toContain(SESSION_UID_OPTION);
  });
});

describe.each([18, 22] as const)('draft-%i SESSION_UID, 64-bit integer', (draft) => {
  it.each([
    { value: 0n, digits: '0000000000000000' },
    { value: 0xa1b2c3d4e5f60718n, digits: 'a1b2c3d4e5f60718' },
    { value: MAX_UINT64, digits: 'ffffffffffffffff' },
  ])('reads the integer as $digits', ({ value, digits }) => {
    expect(hex(connect(draft, [[SESSION_UID_OPTION, [value]]]).sessionUid)).toBe(digits);
  });

  it('is read beside a 16-byte option', () => {
    const client = connect(draft, [[SESSION_UID_OPTION, [7n]], [BYTES_OPTION, [UID]]]);
    expect(hex(client.sessionUid)).toBe('0000000000000007');
  });

  it('repeated, is none and the session goes on', () => {
    expect(connect(draft, [[SESSION_UID_OPTION, [1n, 2n]], [BYTES_OPTION, [UID]]]).sessionUid).toBeUndefined();
  });
});

it('draft 16 ignores the integer form', () => {
  expect(connect(16, [[SESSION_UID_OPTION, [varint(5)]]]).sessionUid).toBeUndefined();
});

it('a server ignores SESSION_UID from a client', () => {
  const server = new Session(EndpointRole.SERVER, 18);
  server.handleControlMessage({ type: 'SETUP', setupOptions: new Map([[SESSION_UID_OPTION, [5n]]]) } as never);
  expect(server.sessionUid).toBeUndefined();
});
