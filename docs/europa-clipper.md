# Europa Clipper, launch to Jupiter

Open **Browse examples → Europa Clipper**. One catalog follows the spacecraft from its first published state after launch in October 2024 to the end of the reference trajectory in September 2034. The scene starts at a Europa flyby in March 2031. Use **Viewpoints** or **Activities** to go to the launch, the Mars and Earth gravity assists, the cruise, the arrival at Jupiter and each flyby.

## Where the position comes from

NAIF publishes several overlapping trajectories. The catalog loads the smallest set that gives every epoch its best available solution, in this order of preference:

1. **Reconstructed:** delivered after the fact, fitted to tracking data over the whole span.
2. **Navigation solution:** fitted to tracking data up to a cutoff, and a prediction after it. The two parts are labeled separately, and the newest cutoff wins.
3. **Reference trajectory:** the mission design. It is planned, not flown, and it supplies the whole Jupiter tour.

**Body Info** names the solution in force, and the **Trajectory source** lane on the timeline shows where each one applies. Positions step where one solution hands over to the next: by under 200 km between navigation solutions, and by about 8,500 km in April 2027, where the last navigation solution ends and the reference trajectory takes over. Trails are split there and are not joined. The measured steps, coverage and encounters are in [navigation.json](validation/europa-clipper/navigation.json).

## Flybys

Encounters are the local minima of distance in the loaded trajectory, without light time. They count approaches within 10,000 km of the centers of Europa, Ganymede and Callisto, and within 20,000 km of Io. Altitudes are above the reference spheroid in `pck00011.tpc`. Europa has 53: 49 at altitudes up to about 200 km, and four more distant passes. The numbers count flybys in time order. They are not the mission's own designations.

Every trajectory file also carries the planets and Galilean moons, so it overrides DE440s for them. The copies agree with DE440s and with each other, so they add no steps of their own. Planets and moons use SPICE ephemerides throughout, so flyby geometry does not mix in analytical positions. Mars uses its system barycenter, which its two small moons move by less than a metre.

## Attitude

No attitude kernel is loaded yet. During the cruise the spacecraft is a position marker. In the tour the model faces Europa so the instrument cones have something to show. That pointing is an illustration and not a planned observation.

## Refreshing the kernels

NAIF adds a navigation solution every few weeks. The steps need access to `naif.jpl.nasa.gov`:

```bash
npm run build
node scripts/build-europa-clipper-mission.mjs select
bash scripts/fetch-europa-clipper-kernels.sh
node scripts/build-europa-clipper-mission.mjs build --pin
npx vitest run --project scripts scripts/europa-clipper
```

- `select` reads NAIF's directory, skips trial deliveries (no-burn, preliminary and collision-avoidance alternatives), and rewrites `scripts/europa-clipper-kernels.json` and the fetch script's list. Review that diff before you go on.
- `build --pin` records each new file's size and SHA-256, measures the set with CSPICE, and rewrites the arcs, activities, viewpoints and kernel list in `europa-clipper.json`. Without `--pin` it refuses a file that is not the pinned one.
- The tests rebuild the catalog in memory and compare the scene's positions with direct CSPICE queries.

Publish the kernels as a new `kernels/europa-clipper` build before merging, so the hosted catalog finds them. See [data hosting](data-hosting.md#publishing).
