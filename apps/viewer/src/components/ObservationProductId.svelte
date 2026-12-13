<script lang="ts">
  import { Copy } from 'lucide-svelte';
  import Button from '$lib/components/ui/button/button.svelte';

  let { value }: { value: string } = $props();
  let status = $state('');
  async function copy() {
    try {
      await navigator.clipboard.writeText(value);
      status = 'Product ID copied';
    } catch { status = 'Could not copy product ID'; }
  }
</script>

<div class="flex min-w-0 items-start gap-2">
  <div class="min-w-0 flex-1">
    <p class="ui-helper text-text-secondary">Product ID</p>
    <p class="ui-body select-text [overflow-wrap:anywhere]">{value}</p>
  </div>
  <Button size="icon-sm" variant="ghost" aria-label="Copy product ID" title="Copy product ID" onclick={copy}><Copy size={14} /></Button>
  <span class="sr-only" role="status">{status}</span>
</div>
