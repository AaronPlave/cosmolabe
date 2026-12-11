import { describe, expect, it } from 'vitest';
import { cubeTileId } from '../surface/CubeSphere.js';
import { ImageryRefinement, imageryChildren } from '../surface/ImageryRefinement.js';
import type { ImageryAddress } from '../surface/CubeImagery.js';
const root: ImageryAddress = { face: 'py', level: 0, x: 0, y: 0 };
const children = imageryChildren(root), grandchildren = children.flatMap(imageryChildren);
const ids = [root, ...children, ...grandchildren].map(cubeTileId);
const levels = (frame: ReturnType<ImageryRefinement['update']>) => [...new Set(frame.cover.map(c => c.image.level))];

describe('persistent imagery replacement hierarchy', () => {
  it('requeues evicted committed pages and restores a sibling group coherently', () => {
    const tree = new ImageryRefinement(ids), ready = new Set(ids);
    const tick = (n: number) => tree.update(grandchildren, a => ready.has(cubeTileId(a)), n);
    expect(levels(tick(0))).toEqual([2]);
    const lost = imageryChildren(children[0]);
    lost.forEach(a => ready.delete(cubeTileId(a)));
    const evicted = tick(1);
    expect(evicted.loading.flat().map(cubeTileId)).toEqual(lost.map(cubeTileId));
    expect(evicted.cover.filter(c => c.image.level === 2)).toHaveLength(12);
    for (let n = 0; n < lost.length; n++) {
      ready.add(cubeTileId(lost[n])); const frame = tick(n + 2);
      expect(frame.cover.filter(c => c.image.level === 2)).toHaveLength(n === 3 ? 16 : 12);
    }
  });
  it('recovers missing intermediate pages without hiding valid published descendants', () => {
    const tree = new ImageryRefinement(ids), ready = new Set(ids);
    tree.update(grandchildren, a => ready.has(cubeTileId(a)), 0);
    children.forEach(a => ready.delete(cubeTileId(a)));
    grandchildren.slice(0, 4).forEach(a => ready.delete(cubeTileId(a)));
    const frame = tree.update(grandchildren, a => ready.has(cubeTileId(a)), 1);
    expect(frame.loading.flat().map(cubeTileId)).toEqual(children.map(cubeTileId));
    expect(frame.cover.filter(c => c.image.level === 2)).toHaveLength(12);
    expect(frame.cover.filter(c => c.image.level === 0)).toHaveLength(1);
    // Coverage remains disjoint even while source alpha can vary by child.
    for (const c of grandchildren) expect(frame.cover.filter(p => p.patch.level <= c.level &&
      (c.x >> (c.level - p.patch.level)) === p.patch.x && (c.y >> (c.level - p.patch.level)) === p.patch.y)).toHaveLength(1);
    children.forEach(a => ready.add(cubeTileId(a)));
    const parents = tree.update(grandchildren, a => ready.has(cubeTileId(a)), 2);
    expect(parents.cover.filter(c => c.image.level === 2)).toHaveLength(12);
    expect(parents.cover.filter(c => c.image.level === 1)).toHaveLength(1);
    expect(parents.cover.some(c => c.image.level === 0)).toBe(false);
  });
  it('refines a ready region while a separate sibling group waits', () => {
    const deep = grandchildren.flatMap(imageryChildren);
    const tree = new ImageryRefinement([...ids, ...deep.map(cubeTileId)]);
    const ready = new Set([root, ...children].map(cubeTileId));
    const tick = (frame: number) => tree.update(deep, a => ready.has(cubeTileId(a)), frame);
    expect(tick(0).loading).toHaveLength(4);
    const fast = imageryChildren(children[0]);
    fast.forEach(a => ready.add(cubeTileId(a)));
    const next = tick(1);
    expect(next.loading).toHaveLength(7);
    expect(next.loading).toContainEqual(imageryChildren(fast[0]));
    expect(next.cover.filter(c => c.image.level === 2)).toHaveLength(4);
    expect(next.cover.filter(c => c.image.level === 1)).toHaveLength(3);
    imageryChildren(fast[0]).forEach(a => ready.add(cubeTileId(a)));
    expect(tick(2).cover.filter(c => c.image.level === 3)).toHaveLength(4);
    expect(tick(3).cover.filter(c => c.image.level === 1)).toHaveLength(3);
  });
  it('reports ready siblings as dependencies even when descendants or a parent supply the drawn cover', () => {
    const tree = new ImageryRefinement(ids), ready = new Set(ids);
    const update = (frame: number) => tree.update(grandchildren, a => ready.has(cubeTileId(a)), frame);
    const fine = update(1);
    expect(fine.cover.some(({ image }) => image.level === 1)).toBe(false);
    expect(fine.support.map(cubeTileId)).toEqual(expect.arrayContaining(children.map(cubeTileId)));
    const missing = cubeTileId(grandchildren[0]);
    ready.delete(missing);
    const waiting = update(2);
    expect(waiting.support.map(cubeTileId)).toContain(cubeTileId(grandchildren[1]));
    expect(waiting.support.map(cubeTileId)).not.toContain(missing);
    expect(waiting.loading.flat().map(cubeTileId)).toContain(missing);
  });
  it('publishes no partial sibling group under every out-of-order completion', () => {
    const permutations = <T>(a: T[]): T[][] => a.length ? a.flatMap((x,i) => permutations(a.filter((_,j) => i!==j)).map(p => [x,...p])) : [[]];
    for (const order of permutations(children)) {
      const tree = new ImageryRefinement(ids), ready = new Set([cubeTileId(root)]);
      const tick = (n: number) => tree.update(children, a => ready.has(cubeTileId(a)), n);
      expect(levels(tick(0))).toEqual([0]);
      for (let n=0;n<order.length;n++) {
        ready.add(cubeTileId(order[n]));
        const frame = tick(n+1);
        expect(levels(frame)).toEqual(n===3 ? [1] : [0]);
        expect(frame.cover).toHaveLength(n===3 ? 4 : 1);
      }
    }
  });
  it('stages intermediate levels before requesting desired deep leaves', () => {
    const tree = new ImageryRefinement(ids), ready = new Set([cubeTileId(root)]);
    const a = tree.update(grandchildren, p => ready.has(cubeTileId(p)), 1);
    expect(a.loading.flat().map(p=>p.level)).toEqual([1,1,1,1]);
    children.forEach(p=>ready.add(cubeTileId(p)));
    const b = tree.update(grandchildren, p=>ready.has(cubeTileId(p)), 2);
    expect(levels(b)).toEqual([1]);
    expect(b.loading).toHaveLength(4);
    expect(b.loading.every(group => group.length === 4)).toBe(true);
    expect(b.loading.flat().every(p=>p.level===2)).toBe(true);
  });
  it('does not depend on terrain tile identities or their replacement', () => {
    const tree = new ImageryRefinement(ids), ready = () => true;
    const before = tree.update(children,ready,1);
    const after = tree.update(children.map(a=>({...a})),ready,2);
    expect(after.cover).toEqual(before.cover);
    expect(after.loading).toEqual([]);
  });
  it('holds the same committed detail during rapid reversals and coarsens only to ready coverage', () => {
    const tree = new ImageryRefinement(ids, 10);
    tree.update(children,()=>true,0);
    for(let frame=1;frame<40;frame++) {
      expect(levels(tree.update(frame%2 ? [root] : children,()=>true,frame))).toEqual([1]);
    }
    expect(levels(tree.update([root],()=>true,60))).toEqual([0]);
  });
  it('bridges absent parents without requesting invented tiles', () => {
    const sparse = [cubeTileId(root),...grandchildren.map(cubeTileId)];
    const tree = new ImageryRefinement(sparse);
    const result = tree.update(grandchildren,a=>a.level===0,1);
    expect(levels(result)).toEqual([0]);
    expect(result.loading.flat().every(a=>a.level===2)).toBe(true);
    expect(levels(tree.update(grandchildren,()=>true,2))).toEqual([2]);
  });
  it('can traverse a missing root but establishes no false coverage', () => {
    const tree = new ImageryRefinement(grandchildren.map(cubeTileId));
    const first=tree.update(grandchildren,()=>false,0);
    expect(first.cover).toEqual([]);
    expect(first.loading.flat().every(a=>a.level===2)).toBe(true);
    expect(levels(tree.update(grandchildren,()=>true,1))).toEqual([2]);
  });
  it('keeps real fallback through failed intermediate tiles while descendants recover', () => {
    const tree = new ImageryRefinement(ids);
    const result = tree.update(grandchildren,a=>a.level===0,1,()=>true,a=>a.level===1);
    expect(levels(result)).toEqual([0]);
    expect(result.loading.flat().every(a=>a.level===2)).toBe(true);
    const recovered = tree.update(grandchildren,a=>a.level!==1,2,()=>true,a=>a.level===1);
    expect(levels(recovered)).toEqual([2]);
  });
  it('never uses a ready page on the wrong cube face at a seam', () => {
    const other = {...root,face:'px' as const}, otherChildren=imageryChildren(other);
    const tree = new ImageryRefinement([...ids,...[other,...otherChildren].map(cubeTileId)]);
    const frame = tree.update([...children,...otherChildren],a=>a.face==='py'||a.level===0,1);
    expect(frame.cover.filter(c => c.patch.face === 'py').map(c => c.image)).toEqual(children);
    expect(frame.cover.filter(c => c.patch.face === 'px').map(c => c.image)).toEqual([other]);
    const recovered=tree.update([...children,...otherChildren],()=>true,2);
    expect(recovered.cover.every(c=>c.patch.face===c.image.face&&c.image.level===1)).toBe(true);
  });
  it('requests only visible replacement siblings while preserving their complete cover', () => {
    const tree = new ImageryRefinement(ids);
    const visible = (a: ImageryAddress) => a.level===0 || a.x===0;
    const result=tree.update(children,a=>a.level===0,1,visible);
    expect(result.loading.flat()).toHaveLength(2);
    expect(result.loading.flat().every(a=>a.x===0)).toBe(true);
    const complete=tree.update(children,a=>a.level===0||a.x===0,2,visible);
    expect(complete.cover).toHaveLength(2);
    expect(levels(complete)).toEqual([1]);
  });
  it('uses a geometric hysteresis band across slow threshold crossings',()=>{
    const tree=new ImageryRefinement(ids,10);tree.update(children,()=>true,1);
    expect(levels(tree.update([root],()=>true,100,()=>true,()=>false,()=>true))).toEqual([1]);
    expect(levels(tree.update([root],()=>true,105))).toEqual([1]);
    expect(levels(tree.update([root],()=>true,120))).toEqual([0]);
  });
});
