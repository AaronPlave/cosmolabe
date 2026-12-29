<script lang="ts">
  import { DropdownMenu } from 'bits-ui';
  import { closeWithPanel } from '$lib/panel-overlays.svelte.js';
  let { open = $bindable(false), ...rest }: DropdownMenu.RootProps = $props();
  closeWithPanel(() => open, () => { open = false; rest.onOpenChange?.(false); });
</script>
<DropdownMenu.Root bind:open {...rest} />
