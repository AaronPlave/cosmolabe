/**
 * Runs in the page. Watch every draw call of a renderer and return the lit ones
 * (`toneMapped` materials, which write light × exposure) by where they went:
 * the scene buffer, or straight to the canvas, which skips the display step.
 */
export function watchLitDraws(renderer) {
  const seen = { buffer: new Set(), canvas: new Set() };
  const draw = renderer.renderBufferDirect;
  renderer.renderBufferDirect = (camera, scene, geometry, material, object, group) => {
    const target = renderer.getRenderTarget();
    if (material.toneMapped && (target === null || target.isCosmolabeSceneBuffer)) {
      seen[target ? 'buffer' : 'canvas'].add(`${object.name || object.parent?.name || object.type} (${material.type})`);
    }
    return draw(camera, scene, geometry, material, object, group);
  };
  return () => ({ buffer: [...seen.buffer].sort(), canvas: [...seen.canvas].sort() });
}
