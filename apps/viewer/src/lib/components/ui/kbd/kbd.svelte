<script lang="ts">
	/** A key on the keyboard, as shortcut hints show it (help, menus, popovers). */
	import type { HTMLAttributes } from "svelte/elements";
	import { cn, type WithElementRef } from "$lib/utils.js";

	let {
		ref = $bindable(null),
		class: className,
		muted = false,
		children,
		...restProps
	}: WithElementRef<HTMLAttributes<HTMLElement>> & { muted?: boolean } = $props();
</script>

<kbd
	bind:this={ref}
	data-slot="kbd"
	class={cn(
		"inline-flex items-center justify-center rounded border border-border-subtle bg-surface-2 px-1.5 py-0.5 font-mono text-metadata leading-none",
		muted ? "text-text-muted" : "text-text-secondary",
		className
	)}
	{...restProps}
>
	{@render children?.()}
</kbd>
