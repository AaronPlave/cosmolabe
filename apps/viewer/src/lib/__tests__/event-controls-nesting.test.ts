import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parse } from 'svelte/compiler';
import { describe, expect, it } from 'vitest';

/**
 * The event panels put several controls in one result: the card's selection
 * button, the extremum readout that seeks to its own epoch, and the selected
 * result's details with their own time links. A control nested inside a
 * button is invalid HTML and unreachable for keyboard and assistive
 * technology users, and a click on it also selects (and re-seeks) the outer
 * card. This walks the components' templates and fails on any nesting.
 */

const COMPONENTS = [
  'EventFinder.svelte',
  'EventDetails.svelte',
  'EventMetricValue.svelte',
  'shell/SelectedEventInspector.svelte',
];

/** Components that render a control of their own. */
const INTERACTIVE_COMPONENTS = new Set(['EventMetricValue', 'EventDetails']);
const INTERACTIVE_ELEMENTS = new Set(['button', 'a', 'input', 'select', 'textarea', 'summary', 'details']);

interface Node { type?: string; name?: string; attributes?: { type: string; name?: string; value?: unknown }[] }

function attribute(node: Node, name: string): string | true | undefined {
  const attr = node.attributes?.find((a) => a.type === 'Attribute' && a.name === name);
  if (!attr) return undefined;
  if (attr.value === true) return true;
  const parts = Array.isArray(attr.value) ? attr.value : [attr.value];
  return parts.map((p) => (p as { data?: string })?.data ?? '').join('');
}

function isControl(node: Node): boolean {
  if (node.type === 'Component') return INTERACTIVE_COMPONENTS.has(node.name ?? '');
  if (node.type !== 'RegularElement') return false;
  return INTERACTIVE_ELEMENTS.has(node.name ?? '')
    || attribute(node, 'role') === 'button'
    || attribute(node, 'tabindex') !== undefined;
}

/** Every control found inside a `<button>`, as "outer > inner" paths. */
function nested(node: unknown, inside: string | null, out: string[]): string[] {
  if (Array.isArray(node)) {
    for (const child of node) nested(child, inside, out);
    return out;
  }
  if (!node || typeof node !== 'object') return out;
  const n = node as Node & Record<string, unknown>;
  if (n.type && inside && isControl(n)) out.push(`${inside} > ${n.name}`);
  const opens = n.type === 'RegularElement' && n.name === 'button' ? 'button' : inside;
  for (const [key, value] of Object.entries(n)) {
    if (key === 'attributes' || key === 'instance' || key === 'module' || key === 'css') continue;
    nested(value, opens, out);
  }
  return out;
}

describe('event panel controls', () => {
  for (const file of COMPONENTS) {
    it(`${file} nests no control inside a button`, () => {
      const source = readFileSync(fileURLToPath(new URL(`../../components/${file}`, import.meta.url)), 'utf8');
      const ast = parse(source, { modern: true });
      expect(nested(ast.fragment, null, [])).toEqual([]);
    });
  }

  it('catches the nesting it is there to catch', () => {
    const ast = parse('<button><span role="button" tabindex="0">x</span>{#if a}<EventMetricValue />{/if}</button><EventDetails />', { modern: true });
    expect(nested(ast.fragment, null, [])).toEqual(['button > span', 'button > EventMetricValue']);
  });

  it('the extremum readout is a native button, so Enter and Space seek as a click does', () => {
    const source = readFileSync(fileURLToPath(new URL('../../components/EventMetricValue.svelte', import.meta.url)), 'utf8');
    const ast = parse(source, { modern: true });
    const found: Node[] = [];
    const walk = (node: unknown) => {
      if (Array.isArray(node)) return node.forEach(walk);
      if (!node || typeof node !== 'object') return;
      const n = node as Node & Record<string, unknown>;
      if (n.type === 'RegularElement') found.push(n);
      for (const [key, value] of Object.entries(n)) if (key !== 'attributes') walk(value);
    };
    walk(ast.fragment);
    const seek = found.find((n) => n.name === 'button');
    expect(seek).toBeDefined();
    expect(attribute(seek!, 'type')).toBe('button');
    // No hand-rolled key handling or button role on a non-button.
    expect(found.some((n) => attribute(n, 'role') === 'button')).toBe(false);
  });
});
