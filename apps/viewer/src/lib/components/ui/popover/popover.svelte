<script lang="ts">
	import { Popover as PopoverPrimitive } from "bits-ui";
	import { closeWithPanel } from "$lib/panel-overlays.svelte.js";

	let { open = $bindable(false), ...restProps }: PopoverPrimitive.RootProps = $props();
	closeWithPanel(() => open, () => { open = false; restProps.onOpenChange?.(false); });
</script>

<PopoverPrimitive.Root bind:open {...restProps} />
