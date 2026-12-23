import { resolveDeviceBudget, type DeviceBudgetOption } from '@cosmolabe/three';

/**
 * The device budget the viewer runs under (#88): detected, or forced with
 * `?deviceBudget=constrained` / `?deviceBudget=standard` to reproduce a
 * phone's limits on a desktop or lift them on a phone. Read once per page, and
 * used by every renderer on it: the home screen's backdrop creates the WebGL
 * context the scene later reuses, and a context's antialiasing cannot change
 * after it is created.
 */
export const DEVICE_BUDGET_OPTION: DeviceBudgetOption = (() => {
  const requested = typeof location === 'undefined' ? null : new URLSearchParams(location.search).get('deviceBudget');
  return requested === 'constrained' || requested === 'standard' ? requested : 'auto';
})();

export const deviceBudget = resolveDeviceBudget(DEVICE_BUDGET_OPTION);
