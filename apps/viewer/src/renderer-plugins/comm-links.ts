import type { ContactWindow, HostData } from '@cosmolabe/core';
import { CommLinkPlugin } from '@cosmolabe/three';
import type { CommLinkRegistration } from './public-types';

/**
 * The stock communication-link plugin, driven by the host's own state. A live
 * link is a window from its start to the latest time the host knows it held,
 * and the host extends it as telemetry arrives; the line does not outlive the
 * window when the person scrubs past it.
 */
export function createCommLinkRegistration(id = 'comm-links'): CommLinkRegistration {
  let contacts: HostData<readonly ContactWindow[]> | undefined;
  // The plugin of the most recent scene. A replaced scene's plugin is disposed
  // by the workspace and ignores updates, so it need not be forgotten.
  let current: CommLinkPlugin | undefined;
  return {
    id,
    create() {
      current = new CommLinkPlugin();
      current.setContactWindows(contacts);
      return current;
    },
    setContactWindows(next) {
      // Validate and snapshot first (a plugin with no scene only checks and
      // copies): later changes to the host's objects reach neither this scene
      // nor the next, and an invalid supply leaves both as they were.
      const checked = new CommLinkPlugin();
      checked.setContactWindows(next);
      contacts = checked.contactWindows;
      current?.setContactWindows(contacts);
    },
  };
}
