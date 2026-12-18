/** Ground-level Mars poses of the #417 matte-surface validation, shared by later lighting work (#209). */
export const galeCatalog = 'test-catalogs/msl-dingo-gap';
export const galeView = {
  version: 1,
  catalog: { catalog: galeCatalog },
  time: { kind: 'fixed', source: 'ET', et: 445536684.858101 },
  view: {
    kind: 'pose', version: 1, frame: 'ECLIPJ2000', origin: 'Mars',
    camera: {
      position: [-2489.0553469321935, 2288.4442081842603, -273.99264378626776],
      target: [-2488.3166653344315, 2289.4243300279495, -272.95767499065647],
      up: [-0.8631245211683495, 0.265152632862263, -0.42977917846740477], fov: 60,
    },
  },
  navigation: { selected: 'Mars', tracked: 'Mars', lookAt: null, mode: 'sc-fixed' },
  playback: { playing: false, rate: 60 },
  display: { trajectories: true, labels: true, grid: false, axes: false, sensors: true, sensorLabels: true },
};

export const jezeroCatalog = 'test-catalogs/ingenuity-jezero';

/**
 * Page function: after the Jezero catalog's terrain has settled, put the camera
 * 60 m above and 200 m south of Wright Brothers Field, looking at it.
 */
export const placeJezeroCamera = async () => {
  const r = window.renderer, b = r.getBodyMesh('Mars'), c = r.camera;
  const lat = 18.44486301 * Math.PI / 180, lon = 77.45101915 * Math.PI / 180;
  const up = c.position.clone().set(Math.cos(lat) * Math.cos(lon), Math.cos(lat) * Math.sin(lon), Math.sin(lat));
  const ray = { origin: { xKm: up.x * 3500, yKm: up.y * 3500, zKm: up.z * 3500 },
    direction: up.clone().negate().toArray(), nearKm: 0, farKm: 200 };
  const options = { maxMeshErrorKm: 0 };
  await b.terrainManager.cube.surface.ensureRayCoverage(ray, options, AbortSignal.timeout(30_000));
  const hit = b.intersectTerrainRay(ray, options);
  if (hit?.kind !== 'hit') throw new Error('Missing Jezero terrain');
  const q = b.bodyToWorldQuaternion(b.quaternion.clone()), ctl = r.cameraController.controls;
  const p = c.position.clone().set(hit.position.xKm, hit.position.yKm, hit.position.zKm);
  const toWorld = v => v.clone().applyQuaternion(q).multiplyScalar(r.scaleFactor).add(b.position);
  const north = c.position.clone().set(-Math.sin(lat) * Math.cos(lon), -Math.sin(lat) * Math.sin(lon), Math.cos(lat));
  ctl.target.copy(toWorld(p));
  c.position.copy(toWorld(p.clone().addScaledVector(up, .060).addScaledVector(north, -.200)));
  c.up.copy(up.applyQuaternion(q));
  c.lookAt(ctl.target);
  r.renderFrame();
};
