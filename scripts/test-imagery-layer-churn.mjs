/** Real WebGL regression. Run against a viewer serving the LRO catalog and its assets. */
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { PNG } from 'pngjs';

const base = process.argv[2] ?? 'http://127.0.0.1:5187';
const browser = await chromium.launch({
  executablePath: process.env.CL_CHROMIUM ?? (process.platform === 'darwin' ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' : undefined),
  args: ['--ignore-gpu-blocklist', '--enable-gpu', ...(process.platform === 'darwin' ? ['--use-angle=metal'] : ['--enable-unsafe-swiftshader'])],
});
try {
  const page = await browser.newPage({ viewport: { width: 1080, height: 720 } });
  await page.goto(`${base}/?catalog=test-catalogs/lro-moon`, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => window.renderer?.getBodyMesh('Moon')?.terrainManager?.cubeImageryStats?.blocks > 0,
    null, { timeout: 120_000 });
  const { stages, removed } = await page.evaluate(async () => {
    const r = window.renderer;
    const layer = r.getBodyMesh('Moon').terrainManager.cubeImageryLayer;
    const webgl = r.getContext().webglRenderer;
    window.cosmo.setPlaying(false);
    if (!window.cosmo.viewpoint('Lunar North Pole')) throw new Error('Missing lunar viewpoint');
    r.cameraController.cancelAnimation();
    const catalogOverlays = layer.imageryLayers.filter(l => l.optional);
    for (const overlay of catalogOverlays) layer.setLayerVisible(overlay.id, false);
    const capture = () => {
      const original = webgl.render;
      let image;
      webgl.render = function (scene, camera) {
        const out = original.call(this, scene, camera);
        if (scene === r.scene && camera.layers.mask === 1) image = this.domElement.toDataURL();
        return out;
      };
      try { r.renderFrame(); } finally { webgl.render = original; }
      const materials = [...layer.tiles.values()].filter(tile => tile.scene.visible)
        .flatMap(tile => tile.meshes.map(mesh => webgl.properties.get(mesh.material))).filter(info => info.currentProgram);
      return { image, wide: layer.wideCompositor, bindings: materials.filter(info => info.uniforms?.cubeLayer0_enabled).length, materials: materials.length };
    };
    for (let frame = 0; frame < 20; frame++) await new Promise(requestAnimationFrame);
    const before = capture();
    const source = { kind: 'provider', provider: 'nasa-trek' };
    const { products } = await window.cosmo.discoverImagery('Moon', source, { query: 'Apollo15' });
    const overlays = products.filter(p => p.requiresInspection).slice(0, 2);
    if (overlays.length !== 2) throw new Error('Need two live Trek products to exercise the wide compositor');
    const added = [];
    for (const product of overlays) added.push((await window.cosmo.addImagery('Moon', { ...source, product: product.id })).id);
    for (const overlay of catalogOverlays) layer.setLayerVisible(overlay.id, true);
    const wide = capture();
    for (const overlay of catalogOverlays) layer.setLayerVisible(overlay.id, false);
    const removed = added.every(id => window.cosmo.removeImagery('Moon', id));
    const after = capture();
    return { stages: { before, wide, after }, removed };
  });
  assert.equal(removed, true);
  assert.deepEqual(Object.values(stages).map(stage => stage.wide), [false, true, false]);
  for (const stage of Object.values(stages)) {
    assert.ok(stage.materials > 0);
    assert.equal(stage.bindings, stage.materials, 'Compositor program lost live base page uniforms');
  }
  const pixels = stage => PNG.sync.read(Buffer.from(stage.image.split(',')[1], 'base64')).data;
  const before = pixels(stages.before), after = pixels(stages.after);
  let changed = 0;
  for (let i = 0; i < before.length; i += 4) {
    if (Math.max(...[0, 1, 2].map(channel => Math.abs(before[i + channel] - after[i + channel]))) > 16) changed++;
  }
  assert.ok(changed / (before.length / 4) < 0.005, `Base imagery changed at ${changed} pixels`);
  console.log(`Moon base imagery after switching compositor programs: ${changed} of ${before.length / 4} pixels changed by more than 16 levels.`);
} finally {
  await browser.close();
}
