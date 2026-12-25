import { describe, expect, it } from 'vitest';
import { imageryToggle } from '../imagery-visibility';

describe('imagery visibility checkbox (#428)', () => {
  it('keeps a layer waiting for texture units checked, so a click asks to turn it off', () => {
    const waiting = imageryToggle({ visible: true, limitedBy: 'texture-units' });
    expect(waiting).toEqual({ checked: true, indeterminate: true, waiting: true, shown: false });
    // A click flips `checked`: the change the box sends is false, which cancels the wait.
    expect(!waiting.checked).toBe(false);
  });

  it('reads plain layers as before', () => {
    expect(imageryToggle({ visible: true, limitedBy: null })).toEqual({ checked: true, indeterminate: false, waiting: false, shown: true });
    expect(imageryToggle({ visible: false, limitedBy: null })).toEqual({ checked: false, indeterminate: false, waiting: false, shown: false });
    // Turned off by the viewer: not waiting, whatever the budget last said.
    expect(imageryToggle({ visible: false, limitedBy: 'texture-units' })).toMatchObject({ checked: false, waiting: false });
  });
});
