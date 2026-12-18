import type { ImageryBounds } from '@cosmolabe/control';
import type { ImageryViewSnapshot } from '@cosmolabe/three';

type View = Pick<ImageryViewSnapshot, 'overlaps'> | null;
type Candidate = {
  product: { id: string };
  bounds: ImageryBounds | null;
  latitude: NonNullable<Parameters<ImageryViewSnapshot['overlaps']>[1]>;
};

/** Finish each pose before scanning the latest one. The owner cancels when the search changes. */
export function createImageryViewScan(products: readonly Candidate[], publish: (ids: Set<string>) => void) {
  let latest: View | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;

  function start(view: View) {
    const ids = new Set<string>();
    let index = 0;
    function batch() {
      if (view && index < products.length) {
        // Give rendering and input a turn between batches.
        const deadline = performance.now() + 3;
        do {
          const { product, bounds, latitude } = products[index++];
          if (bounds && view.overlaps(bounds, latitude)) ids.add(product.id);
        } while (index < products.length && performance.now() < deadline);
        if (index < products.length) {
          timer = setTimeout(batch, 0);
          return;
        }
      }
      publish(ids);
      timer = undefined;
      if (latest !== undefined) {
        const next = latest;
        latest = undefined;
        start(next);
      }
    }
    timer = setTimeout(batch, 0);
  }

  return {
    update(view: View) {
      if (timer === undefined) start(view);
      else latest = view;
    },
    cancel() {
      clearTimeout(timer);
      timer = latest = undefined;
    },
  };
}
