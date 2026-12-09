import { afterEach, describe, expect, it, vi } from 'vitest';
import * as THREE from 'three';
import { LabelManager } from '../LabelManager.js';
import type { BodyMesh } from '../BodyMesh.js';

// #337 review: hover temporarily pins a label so it survives decluttering, but
// that transient pin must not read as a selected/tracked focus.

function stubCanvas(): void {
  vi.stubGlobal('document', {
    createElement: () => {
      const ctx = { font: '', textBaseline: '', shadowColor: '', shadowBlur: 0, fillStyle: '',
        measureText: () => ({ width: 40 }), fillText() {} };
      return { width: 64, height: 24, getContext: () => ctx };
    },
  });
  vi.stubGlobal('window', { devicePixelRatio: 1 });
}

const body = (name: string) => ({
  body: { name, classification: 'spacecraft', geometryType: 'Point', labelColor: undefined, geometryData: undefined },
  position: new THREE.Vector3(), parent: new THREE.Object3D(), present: true, displayRadius: 1, scaleFactor: 1e-6,
}) as unknown as BodyMesh;

afterEach(() => vi.unstubAllGlobals());

describe('LabelManager.isLabelPinnedByHost', () => {
  it('is false for a hover-only pin, true for a host pin, and survives hover on a host-pinned label', () => {
    stubCanvas();
    const labels = new LabelManager(undefined as unknown as HTMLElement);
    labels.addLabel(body('Clipper'));
    labels.addLabel(body('Other'));

    labels.setLabelHighlighted('Clipper');
    expect(labels.isLabelPinnedByHost('Clipper')).toBe(false);
    labels.setLabelHighlighted(null);
    expect(labels.isLabelPinnedByHost('Clipper')).toBe(false);

    labels.setLabelPinned('Clipper', true);
    expect(labels.isLabelPinnedByHost('Clipper')).toBe(true);
    labels.setLabelHighlighted('Clipper'); // hovering a selected body keeps it selected
    expect(labels.isLabelPinnedByHost('Clipper')).toBe(true);
    labels.setLabelHighlighted(null);
    expect(labels.isLabelPinnedByHost('Clipper')).toBe(true);

    labels.setLabelPinned('Clipper', false);
    expect(labels.isLabelPinnedByHost('Clipper')).toBe(false);
    expect(labels.isLabelPinnedByHost('Other')).toBe(false);
  });

  it('shows a label the catalog hid at load, creating it on demand', () => {
    stubCanvas();
    const labels = new LabelManager(undefined as unknown as HTMLElement);
    expect(labels.isLabelVisible('Site')).toBeNull();
    labels.setLabelVisible('Site', true);
    expect(labels.isLabelVisible('Site')).toBeNull();
    labels.setLabelVisible('Site', true, body('Site'));
    expect(labels.isLabelVisible('Site')).toBe(true);
    labels.setLabelVisible('Site', false, body('Site'));
    expect(labels.isLabelVisible('Site')).toBe(false);
  });

  it('preserves individual hide and show requests across global toggles', () => {
    stubCanvas();
    const labels = new LabelManager(undefined as unknown as HTMLElement);
    labels.addLabel(body('Hidden'));
    labels.addLabel(body('Ordinary'));
    labels.setLabelVisible('Hidden', false);
    labels.setAllVisible(false);
    labels.setLabelVisible('Site', true, body('Site'));
    expect(labels.isLabelVisible('Site')).toBe(false);
    expect(labels.getLabelState('Site')?.enabled).toBe(false);
    labels.setAllVisible(true);
    expect(labels.isLabelVisible('Hidden')).toBe(false);
    expect(labels.isLabelVisible('Ordinary')).toBe(true);
    expect(labels.isLabelVisible('Site')).toBe(true);
    expect(labels.getLabelState('Site')?.enabled).toBe(true);
  });
});

it('keeps host, persistent selection and hover ownership separate in either order', () => {
  stubCanvas();
  const labels = new LabelManager(undefined as unknown as HTMLElement);
  labels.addLabel(body('Earth'));
  labels.setLabelHighlighted('Earth');
  labels.setLabelPinned('Earth', true);
  labels.setLabelHighlighted(null);
  expect(labels.isLabelPinnedByHost('Earth')).toBe(true);
  labels.setPersistentHighlights(['Earth']);
  labels.setLabelPinned('Earth', false);
  expect(labels.isFocused('Earth')).toBe(true);
  expect(labels.isLabelPinnedByHost('Earth')).toBe(false);
  labels.setLabelHighlighted('Earth');
  labels.setPersistentHighlights([]);
  expect(labels.isFocused('Earth')).toBe(false);
  labels.setLabelHighlighted(null);
});
