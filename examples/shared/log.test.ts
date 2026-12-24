import { describe, expect, it } from 'vitest';
import { LogPanel } from './log.js';

function fakeDetails(open = false) {
  const listeners: Array<() => void> = [];
  return {
    open,
    addEventListener(_type: string, fn: () => void) { listeners.push(fn); },
    toggle(open: boolean) { this.open = open; for (const fn of listeners) fn(); },
  };
}

function fakePre(initial: string[] = []) {
  type Node = { textContent: string; remove(): void };
  const nodes: Node[] = [];
  const node = (textContent: string): Node => ({ textContent, remove() { nodes.splice(nodes.indexOf(this), 1); } });
  nodes.push(...initial.map(node));
  return {
    nodes,
    writes: 0,
    get childNodes() { return nodes; },
    get firstChild() { return nodes[0] ?? null; },
    scrollTop: 0,
    get scrollHeight() { return nodes.length * 10; },
    append(...lines: string[]) { this.writes++; nodes.push(...lines.map(node)); },
    replaceChildren(...lines: string[]) { this.writes++; nodes.splice(0, nodes.length, ...lines.map(node)); },
    get text() { return nodes.map((n) => n.textContent).join(''); },
  };
}

describe('LogPanel', () => {
  it('keeps lines out of the <pre> while closed and writes them all when it opens', () => {
    const details = fakeDetails();
    const pre = fakePre();
    const panel = new LogPanel(details, pre);
    const writes = pre.writes;
    panel.append('a\n');
    panel.append('b\n');
    expect(pre.writes).toBe(writes);
    expect(pre.text).toBe('');
    expect(panel.text()).toBe('a\nb\n');
    details.toggle(true);
    expect(pre.text).toBe('a\nb\n');
    expect(pre.scrollTop).toBe(pre.scrollHeight);
    panel.append('c\n');
    expect(pre.text).toBe('a\nb\nc\n');
  });

  it('empties the <pre> on close and keeps only the last lines', () => {
    const details = fakeDetails(true);
    const pre = fakePre();
    const panel = new LogPanel(details, pre, 3);
    for (const l of ['1\n', '2\n', '3\n', '4\n']) panel.append(l);
    expect(pre.text).toBe('2\n3\n4\n');
    details.toggle(false);
    expect(pre.text).toBe('');
    panel.append('5\n');
    expect(panel.text()).toBe('3\n4\n5\n');
    details.toggle(true);
    expect(pre.text).toBe('3\n4\n5\n');
  });

  it('takes over lines already in the <pre>', () => {
    const details = fakeDetails();
    const pre = fakePre(['early\n']);
    const panel = new LogPanel(details, pre);
    expect(pre.text).toBe('');
    expect(panel.text()).toBe('early\n');
  });
});
