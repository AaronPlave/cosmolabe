<script lang="ts">
	import { Select as SelectPrimitive } from "bits-ui";
	import { closeWithPanel } from "$lib/panel-overlays.svelte.js";

	let {
		open = $bindable(false),
		value = $bindable(),
		...restProps
	}: SelectPrimitive.RootProps = $props();
	closeWithPanel(() => open, () => { open = false; restProps.onOpenChange?.(false); });
</script>

<SelectPrimitive.Root bind:open bind:value={value as never} {...restProps} />
