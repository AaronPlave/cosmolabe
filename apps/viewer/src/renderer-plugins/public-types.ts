import type { ContactWindow, HostData } from '@cosmolabe/core';
import type { RendererPluginRegistration } from '../embed-api';

/** A registration for `MountOptions.rendererPlugins` that draws the host's contacts. */
export interface CommLinkRegistration extends RendererPluginRegistration {
  /**
   * Replace the contacts to draw, each a line between two bodies while ET is
   * within its window and the supply's `provenance.validity`, if it has one.
   * The workspace never decides contact itself here: a supply with no windows
   * draws no links, and `undefined` clears them. A body the scene does not
   * have, or that has no state at the displayed time, hides that link only.
   * The latest supply is drawn in every scene loaded from now on. An invalid
   * window throws and changes nothing.
   */
  setContactWindows(contacts: HostData<readonly ContactWindow[]> | undefined): void;
}

/**
 * The stock communication-link plugin as a registration, driven by the host's
 * own state: a link between two bodies for each contact window.
 */
export declare function createCommLinkRegistration(id?: string): CommLinkRegistration;
