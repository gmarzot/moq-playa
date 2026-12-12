/** SESSION_UID: the ID a relay gives a session in its SETUP (SERVER_SETUP on draft 16). */
import { describe, it, expect } from 'vitest';
import { Session } from './session.js';
import { EndpointRole, SessionState } from './types.js';
import { createControlCodec } from '../control/codec.js';
import { SESSION_UID_OPTION, SetupParam } from '../control/parameters.js';
import { varint } from '../primitives/varint.js';
import type { ControlMessage } from '../control/messages.js';

const UID = Uint8Array.from({ length: 16 }, (_, i) => i * 16 + 1);

describe.each([16, 18, 22] as const)('draft-%i SESSION_UID', (draft) => {
  /** A relay's setup message with the given option values, over the wire. */
  function relaySetup(values: Uint8Array[]): ControlMessage {
    const options = values.length > 0 ? [[SESSION_UID_OPTION, values] as const] : [];
    const msg = (draft === 16
      ? { type: 'SERVER_SETUP', parameters: new Map([[SetupParam.MAX_REQUEST_ID, [varint(10)]], ...options] as never) }
      : { type: 'SETUP', setupOptions: new Map(options as never) }) as ControlMessage;
    const codec = createControlCodec(draft);
    return codec.decode(codec.encode(msg), 0).message;
  }
  function connect(values: Uint8Array[]): Session {
    const client = new Session(EndpointRole.CLIENT, draft);
    client.initiateSetup();
    const actions = client.handleControlMessage(relaySetup(values));
    expect(actions.filter((a) => a.type === 'close_connection')).toEqual([]);
    expect(client.state).toBe(SessionState.ESTABLISHED);
    return client;
  }

  it('is read from the relay\'s setup message', () => {
    expect(connect([UID]).sessionUid).toEqual(UID);
  });

  it.each([
    ['absent', []],
    ['empty', [new Uint8Array(0)]],
    ['too short', [UID.slice(1)]],
    ['too long', [new Uint8Array(17)]],
    ['repeated', [UID, UID]],
  ])('is undefined and the session goes on when the option is %s', (_name, values) => {
    expect(connect(values).sessionUid).toBeUndefined();
  });

  it('is not sent by a client', () => {
    const actions = new Session(EndpointRole.CLIENT, draft).initiateSetup();
    const msg = (actions[0] as unknown as { message: { parameters?: Map<bigint, unknown>; setupOptions?: Map<bigint, unknown> } }).message;
    expect([...(msg.parameters ?? msg.setupOptions)!.keys()]).not.toContain(SESSION_UID_OPTION);
  });
});

it('a server ignores SESSION_UID from a client', () => {
  const server = new Session(EndpointRole.SERVER, 18);
  server.handleControlMessage({ type: 'SETUP', setupOptions: new Map([[SESSION_UID_OPTION, [UID]]]) } as never);
  expect(server.sessionUid).toBeUndefined();
});
