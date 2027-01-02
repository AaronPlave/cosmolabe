/**
 * Copy view link, as one action with one status, whichever control ran it: the
 * Views flyout, a pin, search or the phone's Tools sheet.
 */
import { copyViewLink } from './view-link';
import { ef } from './event-finder.svelte';
import { vs } from './viewer-state.svelte';
import { resettable } from './session.svelte';

export const share = $state({ status: '', error: false, busy: false });
resettable(share);

let timer: ReturnType<typeof setTimeout> | undefined;

/** Why a link cannot be copied now, or null. */
export function shareBlocked(): string | null {
  if (share.busy) return 'Copying';
  if (!vs.assetsReady || vs.showLoading) return 'Wait for the catalog to load';
  if (ef.running || ef.restoring) return 'Wait for the event search';
  return null;
}

export function dismissShareNotice(): void {
  clearTimeout(timer);
  share.status = '';
}

export async function shareView(): Promise<void> {
  if (shareBlocked()) return;
  dismissShareNotice();
  share.busy = true;
  try {
    await copyViewLink();
    share.error = false;
    share.status = 'View link copied';
  } catch (err) {
    share.error = true;
    share.status = err instanceof Error ? err.message : String(err);
  } finally {
    share.busy = false;
    timer = setTimeout(() => { share.status = ''; }, 6000);
  }
}
