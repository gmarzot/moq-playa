/**
 * The latest `.session/analytics` group each way: two scrolling panes for a page's transport panel, laid out or as
 * on the wire, held on request, each with a copy button.
 */

import type { SessionTrackGroup, SessionTrackGroups } from '@openmoq/player';
import { copyText } from './copyable.js';
import './session-track-panes.css';

const td = new TextDecoder();

/** A group's payload for display, and its set count; a payload that is not JSON as received. */
export function groupText(group: SessionTrackGroup, laidOut: boolean): { readonly text: string; readonly sets?: number } {
  const wire = td.decode(group.payload);
  let parsed: unknown;
  try {
    parsed = JSON.parse(wire);
  } catch {
    return { text: wire };
  }
  const sets = (parsed as { sets?: unknown } | null)?.sets;
  let text = wire;
  if (laidOut) {
    try {
      text = JSON.stringify(parsed, null, 2);
    } catch {
      // Too deeply nested to lay out: shown as on the wire.
    }
  }
  return { text, ...(Array.isArray(sets) ? { sets: sets.length } : {}) };
}

/** The line over a pane: direction, then group, size, sets and age. */
export function groupLine(
  direction: string, group: SessionTrackGroup | null, sets: number | undefined, nowMs: number, held: boolean, none: string,
): string {
  if (!group) return `${direction} · ${none}`;
  const ageS = Math.max(0, (nowMs - group.at) / 1000);
  return [
    direction, `group ${group.groupId} · object ${group.objectId}`, `${group.payload.byteLength.toLocaleString('en-US')} B`,
    ...(sets !== undefined ? [`${sets} set${sets === 1 ? '' : 's'}`] : []),
    `${ageS < 10 ? ageS.toFixed(1) : Math.round(ageS)} s ago`,
    ...(held ? ['held'] : []),
  ].join(' · ');
}

export interface SessionTrackPanes {
  /** Whether the panes are open: read the groups only then. */
  readonly open: boolean;
  /** Show the latest groups; `peer` names the other end of the session. */
  render(groups: SessionTrackGroups | null | undefined, peer: string): void;
}

interface Pane {
  readonly pre: HTMLPreElement;
  readonly line: HTMLDivElement;
  shown: SessionTrackGroup | null;
  /** The other end's name when the shown group arrived, kept while held. */
  peer: string;
  sets: number | undefined;
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className: string, text = ''): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  e.className = className;
  if (text) e.textContent = text;
  return e;
}

/** Add the panes, closed, to `parent`. `self` names this end; `onToggle` runs when they open or close. */
export function mountSessionTrackPanes(parent: HTMLElement, self: string, onToggle?: () => void): SessionTrackPanes {
  const box = el('details', 'st-raw');
  const bar = el('div', 'st-bar');
  const view = el('button', 'st-link');
  const hold = el('button', 'st-link', 'hold');
  view.type = hold.type = 'button';
  hold.title = 'Stop updating both panes, to read or select; click again to follow the latest groups';
  hold.setAttribute('aria-pressed', 'false');
  const controls = el('span', 'st-controls');
  controls.append(view, ' · ', hold);
  bar.append(el('span', '', 'latest group each way'), controls);
  const grid = el('div', 'st-panes');
  box.append(el('summary', '', 'raw .session/analytics'), bar, grid);
  parent.append(box);

  const pane = (): Pane => {
    const line = el('div', 'st-line');
    const wrap = el('div', 'st-wrap');
    const copy = el('button', 'mini st-copy', 'copy');
    copy.type = 'button';
    const pre = el('pre', 'st-json');
    copy.addEventListener('click', () => {
      void copyText(pre.textContent ?? '').then((ok) => {
        copy.textContent = ok ? 'copied' : 'blocked';
        setTimeout(() => { copy.textContent = 'copy'; }, 1200);
      });
    });
    wrap.append(copy, pre);
    const column = el('div', 'st-pane');
    column.append(line, wrap);
    grid.append(column);
    return { pre, line, shown: null, peer: 'server', sets: undefined };
  };
  const sent = pane();
  const received = pane();

  let laidOut = true;
  let held = false;
  let last: { groups: SessionTrackGroups | null | undefined; peer: string } = { groups: null, peer: 'server' };
  const showView = (): void => {
    view.textContent = laidOut ? 'laid out' : 'as on the wire';
    view.title = laidOut ? 'Laid out for reading; click for the payload as on the wire' : 'The payload as on the wire; click to lay it out';
  };
  showView();

  const fill = (p: Pane, group: SessionTrackGroup | null, peer: string, force: boolean): void => {
    if (!held) p.peer = peer;
    if (!force && group === p.shown) return;
    p.shown = group;
    const top = p.pre.scrollTop;
    if (group) {
      const { text, sets } = groupText(group, laidOut);
      p.pre.textContent = text;
      p.sets = sets;
    } else {
      p.pre.textContent = '';
      p.sets = undefined;
    }
    p.pre.scrollTop = top;
  };
  const render = (groups: SessionTrackGroups | null | undefined, peer: string, force = false): void => {
    last = { groups, peer };
    if (!box.open) return;
    fill(sent, held ? sent.shown : groups?.sent ?? null, peer, force);
    fill(received, held ? received.shown : groups?.received ?? null, peer, force);
    const now = Date.now();
    // The title carries the whole line where the pane is too narrow for it.
    sent.line.textContent = sent.line.title =
      groupLine(`${self} → ${sent.peer}`, sent.shown, sent.sets, now, held, 'nothing sent yet');
    received.line.textContent = received.line.title =
      groupLine(`${received.peer} → ${self}`, received.shown, received.sets, now, held, 'nothing received yet');
  };

  view.addEventListener('click', () => {
    laidOut = !laidOut;
    showView();
    render(last.groups, last.peer, true);
  });
  hold.addEventListener('click', () => {
    held = !held;
    hold.textContent = held ? 'held' : 'hold';
    hold.setAttribute('aria-pressed', String(held));
    render(last.groups, last.peer);
  });
  box.addEventListener('toggle', () => onToggle?.());

  return {
    get open() { return box.open; },
    render: (groups, peer) => render(groups, peer),
  };
}
