<script lang="ts" module>
	import { cn, type WithElementRef } from "$lib/utils.js";
	import type { HTMLAnchorAttributes, HTMLButtonAttributes } from "svelte/elements";
	import { type VariantProps, tv } from "tailwind-variants";

	export const buttonVariants = tv({
		base: "focus-visible:border-ring focus-visible:ring-ring/50 aria-invalid:ring-destructive/20 dark:aria-invalid:ring-destructive/40 aria-invalid:border-destructive dark:aria-invalid:border-destructive/50 rounded-lg border border-transparent bg-clip-padding text-sm font-medium focus-visible:ring-3 active:not-aria-[haspopup]:translate-y-px aria-invalid:ring-3 [&_svg:not([class*='size-'])]:size-4 group/button cursor-pointer disabled:cursor-default inline-flex shrink-0 items-center justify-center whitespace-nowrap transition-all outline-none select-none disabled:pointer-events-none disabled:opacity-50 [&_svg]:pointer-events-none [&_svg]:shrink-0",
		variants: {
			variant: {
				default: "bg-primary text-primary-foreground [a]:hover:bg-primary/80",
				outline: "border-border bg-background hover:bg-muted hover:text-foreground dark:bg-input/30 dark:border-input dark:hover:bg-input/50 aria-expanded:bg-muted aria-expanded:text-foreground",
				secondary: "bg-secondary text-secondary-foreground hover:bg-secondary/80 aria-expanded:bg-secondary aria-expanded:text-secondary-foreground",
				/* The timeline's borderless controls (#344 Jan 1): one visible
				   hover, press, open and focus treatment from the app's own
				   control tokens, for transport, speed, range, Tracks and clock. */
				toolbar: "bg-transparent text-foreground hover:bg-[var(--color-control-pressed)] active:bg-[var(--color-control-active)] aria-expanded:bg-[var(--color-control-pressed)] focus-visible:border-transparent focus-visible:ring-2 focus-visible:ring-[var(--color-primary-accent)]",
				/* A checkable or plain action inside a menu: hover and focus fill the
				   row; a checked or pressed state is shown by its checkmark, not a
				   fill (#344 Jan 1). */
				menuitem: "bg-transparent hover:bg-muted hover:text-foreground focus-visible:bg-muted focus-visible:border-transparent focus-visible:ring-0 active:bg-[var(--color-control-pressed)] dark:hover:bg-muted/50 dark:focus-visible:bg-muted/50",
				ghost: "hover:bg-muted hover:text-foreground dark:hover:bg-muted/50 aria-expanded:bg-muted aria-expanded:text-foreground aria-pressed:bg-muted aria-pressed:text-foreground aria-checked:bg-muted aria-checked:text-foreground",
				destructive: "bg-destructive/10 hover:bg-destructive/20 focus-visible:ring-destructive/20 dark:focus-visible:ring-destructive/40 dark:bg-destructive/20 text-destructive focus-visible:border-destructive/40 dark:hover:bg-destructive/30",
				link: "text-primary underline-offset-4 hover:underline",
			},
			size: {
				default: "h-8 gap-1.5 px-2.5 has-data-[icon=inline-end]:pr-2 has-data-[icon=inline-start]:pl-2",
				xs: "h-6 gap-1 rounded-[min(var(--radius-md),10px)] px-2 text-[10px] in-data-[slot=button-group]:rounded-lg has-data-[icon=inline-end]:pr-1.5 has-data-[icon=inline-start]:pl-1.5 [&_svg:not([class*='size-'])]:size-3",
				sm: "h-7 gap-1 rounded-[min(var(--radius-md),12px)] px-2.5 text-[11px] in-data-[slot=button-group]:rounded-lg has-data-[icon=inline-end]:pr-1.5 has-data-[icon=inline-start]:pl-1.5 [&_svg:not([class*='size-'])]:size-3.5",
				lg: "h-9 gap-1.5 px-2.5 has-data-[icon=inline-end]:pr-2 has-data-[icon=inline-start]:pl-2",
				icon: "size-8",
				"icon-xs": "size-6 rounded-[min(var(--radius-md),10px)] in-data-[slot=button-group]:rounded-lg [&_svg:not([class*='size-'])]:size-3",
				"icon-sm": "size-7 rounded-[min(var(--radius-md),12px)] in-data-[slot=button-group]:rounded-lg",
				"icon-lg": "size-9",
				/* Dense toolbars (the timeline dock): the interface's label size,
				   tabular digits, a 24 px control and 14 px icons. */
				/* Sizes in CSS px, not rem: the app's root is 13 px (#344 Jan 1). */
				toolbar: "h-[28px] gap-1 rounded-md px-2 text-[length:var(--text-label)] font-normal tabular-nums [&_svg:not([class*='size-'])]:size-[14px]",
				"icon-toolbar": "size-[28px] rounded-md [&_svg:not([class*='size-'])]:size-[14px]",
				/* Step and play: 32 CSS px targets with 16 px glyphs. */
				transport: "size-[32px] rounded-md [&_svg:not([class*='size-'])]:size-[16px]",
				/* The same on a touch screen: a 34 CSS px target. */
				"transport-touch": "size-[34px] rounded-md [&_svg:not([class*='size-'])]:size-[18px]",
				/* Per-row actions in a dense list (a timeline row's menu or legend). */
				"icon-row": "size-5 rounded-[min(var(--radius-md),6px)] [&_svg:not([class*='size-'])]:size-3",
			},
		},
		defaultVariants: {
			variant: "default",
			size: "default",
		},
	});

	export type ButtonVariant = VariantProps<typeof buttonVariants>["variant"];
	export type ButtonSize = VariantProps<typeof buttonVariants>["size"];

	export type ButtonProps = WithElementRef<HTMLButtonAttributes> &
		WithElementRef<HTMLAnchorAttributes> & {
			variant?: ButtonVariant;
			size?: ButtonSize;
		};
</script>

<script lang="ts">
	let {
		class: className,
		variant = "default",
		size = "default",
		ref = $bindable(null),
		href = undefined,
		type = "button",
		disabled,
		children,
		...restProps
	}: ButtonProps = $props();
</script>

{#if href}
	<a
		bind:this={ref}
		data-slot="button"
		class={cn(buttonVariants({ variant, size }), className)}
		href={disabled ? undefined : href}
		aria-disabled={disabled}
		role={disabled ? "link" : undefined}
		tabindex={disabled ? -1 : undefined}
		{...restProps}
	>
		{@render children?.()}
	</a>
{:else}
	<button
		bind:this={ref}
		data-slot="button"
		class={cn(buttonVariants({ variant, size }), className)}
		{type}
		{disabled}
		{...restProps}
	>
		{@render children?.()}
	</button>
{/if}
