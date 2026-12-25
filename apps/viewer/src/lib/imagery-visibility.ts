import type { ImageryLayerInfo } from '@cosmolabe/three';

type Layer = Pick<ImageryLayerInfo, 'visible' | 'limitedBy'>;

/**
 * An imagery layer's visibility checkbox (#428). `visible` is the viewer's choice; a layer the texture budget holds back
 * (`limitedBy`) is still chosen, so its box stays checked, shown as neither on nor off, and is drawn once there is room.
 * Clicking a checkbox flips `checked`, so on a waiting layer it asks for `false`: that stops the wait.
 */
export function imageryToggle(layer: Layer): { checked: boolean; indeterminate: boolean; waiting: boolean; shown: boolean } {
  const waiting = layer.visible && layer.limitedBy === 'texture-units';
  return { checked: layer.visible, indeterminate: waiting, waiting, shown: layer.visible && !waiting };
}
