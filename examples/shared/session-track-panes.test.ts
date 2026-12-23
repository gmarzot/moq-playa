import { describe, expect, it } from 'vitest';
import { groupLine, groupText } from './session-track-panes.js';

const te = new TextEncoder();
const group = (payload: string, at = 1_000) => ({ groupId: 1797611991212n, objectId: 7n, at, payload: te.encode(payload) });

describe('groupText', () => {
  const wire = '{"version":"draft-02","sets":[{"type":"session","id":"session:1"},{"type":"transport","id":"transport:1"}]}';

  it('lays a report out, or gives it as on the wire, with its set count either way', () => {
    expect(groupText(group(wire), true)).toEqual({ text: JSON.stringify(JSON.parse(wire), null, 2), sets: 2 });
    expect(groupText(group(wire), false)).toEqual({ text: wire, sets: 2 });
  });

  it('falls back to the wire form when a report is too deeply nested to lay out', () => {
    const deep = `{"sets":[],"extra":${'['.repeat(8000)}0${']'.repeat(8000)}}`;
    expect(groupText(group(deep), true)).toEqual({ text: deep, sets: 0 });
  });

  it('gives a payload that is not JSON as received, and no count without sets', () => {
    expect(groupText(group('not json'), true)).toEqual({ text: 'not json' });
    expect(groupText(group('{"version":"draft-02"}'), true)).toEqual({ text: '{\n  "version": "draft-02"\n}' });
  });
});

describe('groupLine', () => {
  it('names the direction, group, size, sets and age, and marks a held pane', () => {
    const g = group('x'.repeat(5886), 10_000);
    expect(groupLine('this player → relay', g, 14, 11_250, false, 'nothing sent yet'))
      .toBe('this player → relay · group 1797611991212 · object 7 · 5,886 B · 14 sets · 1.3 s ago');
    expect(groupLine('relay → this player', g, 1, 42_000, true, 'nothing received yet'))
      .toBe('relay → this player · group 1797611991212 · object 7 · 5,886 B · 1 set · 32 s ago · held');
  });

  it('says so when nothing has gone that way yet', () => {
    expect(groupLine('relay → this player', null, undefined, 0, false, 'nothing received yet'))
      .toBe('relay → this player · nothing received yet');
  });
});
