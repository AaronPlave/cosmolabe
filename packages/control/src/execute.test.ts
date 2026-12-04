import { describe, expect, it } from 'vitest';
import { parse } from './parse.js';
import { execute } from './execute.js';
import { ScriptRuntimeError } from './errors.js';
import { FakeViewer } from './__tests__/fake-host.js';
import type { ViewerControl } from './contracts.js';

async function run(host: ViewerControl, source: string) {
  return execute(parse(source), host);
}

async function failure(host: ViewerControl, source: string): Promise<ScriptRuntimeError> {
  try {
    await run(host, source);
  } catch (err) {
    if (err instanceof ScriptRuntimeError) return err;
    throw err;
  }
  throw new Error(`expected ${JSON.stringify(source)} to fail at runtime, but it did not`);
}

describe('ordering', () => {
  // Every call is awaited, so an async host cannot let a later statement
  // overtake an earlier one — which for a scripted capture would mean
  // photographing the camera before it arrived.
  it('lands calls in source order even when the host is async', async () => {
    const host = new FakeViewer({ async: true });
    await run(host, ['gotoObject Titan', 'setFrame body-fixed Titan', 'screenshot done'].join('\n'));
    expect(host.calls).toEqual([
      'gotoObject("Titan", undefined)',
      'setFrame("body-fixed", "Titan")',
      'screenshot("done")',
    ]);
  });

  it('reports how many statements ran and collects captured frames', async () => {
    const host = new FakeViewer();
    const report = await run(host, ['screenshot a', 'runTo 60', 'screenshot b'].join('\n'));
    expect(report.ran).toBe(3);
    expect(report.images.map((i) => i.label)).toEqual(['a', 'b']);
  });
});

describe('a host that returns false', () => {
  it('becomes an error naming line, verb and a suggestion', async () => {
    const host = new FakeViewer();
    const err = await failure(host, ['setPlaying off', 'gotoObject Titam'].join('\n'));
    expect(err.message).toBe('line 2: gotoObject: no object named "Titam" (did you mean "Titan"?)');
    expect(err.problems[0].kind).toBe('unknown-target');
  });

  it('suggests from the viewpoint list for a viewpoint verb', async () => {
    const host = new FakeViewer();
    const err = await failure(host, 'viewpoint "Ring Plane view"');
    expect(err.message).toContain('no viewpoint named "Ring Plane view"');
    expect(err.message).toContain('did you mean "Ring Plane View"');
  });

  it('stops the run there, leaving later statements unapplied', async () => {
    const host = new FakeViewer();
    const err = await failure(
      host,
      ['setFov 30', 'gotoObject Nowhere', 'setFov 90'].join('\n'),
    );
    expect(err.ran).toBe(1);
    expect(host.camera.fov).toBe(30);
    expect(host.calls).toEqual(['setFov(30)', 'gotoObject("Nowhere", undefined)']);
  });
});

describe('capabilities', () => {
  // The fail-loudly pin. A host without `screenshot` must not skip the
  // statement: the script would "succeed" with no picture to show for it.
  it('raises at the statement whose method the host does not implement', async () => {
    // A host that declares no `screenshot` capability, built by shadowing the
    // fake's own so every other method still works.
    const host: ViewerControl = Object.create(new FakeViewer());
    (host as { screenshot?: unknown }).screenshot = undefined;
    const err = await failure(host, ['runTo 10', 'screenshot', 'runTo 10'].join('\n'));
    expect(err.problems[0].kind).toBe('unsupported');
    expect(err.message).toBe('line 2: screenshot is not supported by this viewer');
    expect(err.ran).toBe(1);
  });
});

describe('a host that throws', () => {
  it('becomes a located error carrying the host message', async () => {
    const host = new FakeViewer();
    host.setFov = () => {
      throw new Error('no camera');
    };
    const err = await failure(host, 'setFov 40');
    expect(err.message).toBe('line 1: setFov: no camera');
    expect(err.problems[0].kind).toBe('failed');
  });
});

describe('recording', () => {
  // A recording that outlives the script that started it keeps filming whatever
  // the user does next and saves it under the script's name.
  it('is stopped when a later statement fails', async () => {
    const host = new FakeViewer();
    await failure(host, ['record on', 'gotoObject Nowhere'].join('\n'));
    expect(host.recording).toBe(false);
    expect(host.calls).toEqual([
      'record(true)',
      'gotoObject("Nowhere", undefined)',
      'record(false)',
    ]);
  });

  it('is left alone when the script stopped it itself', async () => {
    const host = new FakeViewer();
    await failure(host, ['record on', 'record off', 'gotoObject Nowhere'].join('\n'));
    expect(host.calls.filter((c) => c.startsWith('record'))).toEqual([
      'record(true)',
      'record(false)',
    ]);
  });
});

describe('the transcript hook', () => {
  it('sees every statement before it runs', async () => {
    const host = new FakeViewer();
    const seen: number[] = [];
    await execute(parse(['setFov 30', '', '# skip', 'setFov 40'].join('\n')), host, {
      onStatement: (s) => seen.push(s.line),
    });
    expect(seen).toEqual([1, 4]);
  });
});

describe('cancellation', () => {
  it('runs nothing after the signal aborts, and names the statement that did not run', async () => {
    const host = new FakeViewer();
    const controller = new AbortController();
    const announced: number[] = [];
    let caught: unknown;
    try {
      await execute(parse(['runTo 60', 'screenshot a', 'screenshot b'].join('\n')), host, {
        signal: controller.signal,
        onStatement: (s) => {
          announced.push(s.line);
          // Abort as line 1 starts; it is synchronous, so it completes, and
          // the check before line 2 stops the run.
          if (s.line === 1) controller.abort();
        },
      });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(ScriptRuntimeError);
    const err = caught as ScriptRuntimeError;
    expect(err.problems[0]).toMatchObject({ kind: 'cancelled', line: 2 });
    // The unrun line is never announced, so a streamed transcript never shows it running.
    expect(announced).toEqual([1]);
    expect(host.calls.some((c) => c.startsWith('screenshot'))).toBe(false);
  });

  it('interrupts a wait that never ends, and stops the recording at once', async () => {
    // `record on; wait 3600; record off`, closed during the wait. The wait is
    // never released: the run must end, and the recording stop, without it.
    const host = new FakeViewer();
    host.wait = (seconds: number) => {
      host.calls.push(`wait(${seconds})`);
      return new Promise<void>(() => {});
    };
    const controller = new AbortController();
    const running = execute(parse(['record on', 'wait 3600', 'record off'].join('\n')), host, {
      signal: controller.signal,
      onStatement: (s) => {
        if (s.line === 2) queueMicrotask(() => controller.abort());
      },
    });

    await expect(running).rejects.toMatchObject({
      problems: [{ kind: 'cancelled', line: 2, message: 'cancelled while this statement was running' }],
      ran: 1,
    });
    expect(host.recording).toBe(false);
    expect(host.calls.filter((c) => c.startsWith('record'))).toEqual(['record(true)', 'record(false)']);
  });

  it('does not report an abandoned call that fails later', async () => {
    let fail: (e: Error) => void = () => {};
    const host = new FakeViewer();
    host.wait = () => new Promise<void>((_, reject) => { fail = reject; });
    const controller = new AbortController();
    const running = execute(parse('wait 10'), host, {
      signal: controller.signal,
      onStatement: () => queueMicrotask(() => controller.abort()),
    });
    await expect(running).rejects.toMatchObject({ problems: [{ kind: 'cancelled' }] });
    // Would surface as an unhandled rejection and fail the run if it leaked.
    fail(new Error('timer torn down'));
    await Promise.resolve();
  });

  it('runs nothing when the signal is already aborted', async () => {
    const controller = new AbortController();
    controller.abort();
    const host = new FakeViewer();
    await expect(execute(parse('runTo 60'), host, { signal: controller.signal }))
      .rejects.toMatchObject({ problems: [{ kind: 'cancelled', line: 1 }] });
    expect(host.calls).toEqual([]);
  });
});

describe('beforeStatement gate', () => {
  it('holds the run between statements until the gate opens', async () => {
    const host = new FakeViewer();
    let open: () => void = () => {};
    const gates: number[] = [];
    const running = execute(parse(['runTo 1', 'runTo 2', 'runTo 3'].join('\n')), host, {
      beforeStatement: (s) => {
        gates.push(s.line);
        // Hold before line 2 only — a pause after line 1.
        if (s.line === 2) return new Promise<void>((r) => { open = r; });
      },
    });
    await new Promise((r) => setTimeout(r, 0));
    expect(host.calls).toEqual(['runTo(1)']);
    open();
    await running;
    expect(host.calls).toEqual(['runTo(1)', 'runTo(2)', 'runTo(3)']);
    expect(gates).toEqual([1, 2, 3]);
  });

  it('ends a run held at the gate the moment it is cancelled', async () => {
    const host = new FakeViewer();
    const controller = new AbortController();
    const announced: number[] = [];
    const running = execute(parse(['runTo 1', 'runTo 2'].join('\n')), host, {
      signal: controller.signal,
      beforeStatement: (s) => (s.line === 2 ? new Promise<void>(() => {}) : undefined),
      onStatement: (s) => announced.push(s.line),
    });
    await new Promise((r) => setTimeout(r, 0));
    controller.abort();
    await expect(running).rejects.toMatchObject({
      problems: [{ kind: 'cancelled', line: 2, message: 'cancelled before this statement ran' }],
      ran: 1,
    });
    expect(announced).toEqual([1]);
  });
});

describe('navigation verbs', () => {
  it('pass the path and duration a flight asked for, and nothing it did not', async () => {
    const host = new FakeViewer();
    await run(host, ['flyTo Titan', 'flyTo Titan direct', 'flyTo Titan overview 4'].join('\n'));
    expect(host.calls).toEqual([
      'flyTo("Titan", undefined, undefined)',
      'flyTo("Titan", "direct", undefined)',
      'flyTo("Titan", "overview", 4)',
    ]);
  });

  // Path before seconds: `flyTo Titan 3` is a path that is not one.
  it('reject a path that is not one', () => {
    expect(() => parse('flyTo Titan 3')).toThrow('line 1: flyTo: <path> unknown path "3"');
  });

  it('frame what is tracked when not told what', async () => {
    const host = new FakeViewer();
    await run(host, ['track Enceladus', 'frameObject'].join('\n'));
    expect(host.tracked).toBe('Enceladus');
    const err = await failure(new FakeViewer(), 'frameObject');
    expect(err.message).toBe('line 1: frameObject: the viewer refused');
  });

  it('stop a flight, tracking what it was flying to', async () => {
    const host = new FakeViewer();
    await run(host, ['flyTo Titan', 'stopFlight'].join('\n'));
    expect(host.getFlight()).toBeNull();
    expect(host.tracked).toBe('Titan');
  });

  it('suggest a real object for a misspelt destination', async () => {
    const err = await failure(new FakeViewer(), 'jumpTo Enceladas');
    expect(err.message).toBe('line 1: jumpTo: no object named "Enceladas" (did you mean "Enceladus"?)');
  });
});

describe('places and imagery', () => {
  it('goes to a place by its ref, flying unless told to jump', async () => {
    const host = new FakeViewer();
    await run(host, ['gotoPlace "[\\"titan-names\\",\\"42\\"]"', 'gotoPlace "[\\"titan-names\\",\\"42\\"]" jump'].join('\n'));
    expect(host.calls).toEqual([
      'gotoPlace("[\\"titan-names\\",\\"42\\"]", true, undefined)',
      'gotoPlace("[\\"titan-names\\",\\"42\\"]", false, undefined)',
    ]);
    expect(host.selectedPlace).toBe('["titan-names","42"]');
  });

  it('answers a name typed where a ref belongs with the refs it finds', async () => {
    const err = await failure(new FakeViewer(), 'gotoPlace "Kraken"');
    expect(err.message).toBe('line 1: gotoPlace: no place with ref "Kraken" (matching places: Kraken Mare on Titan = "[\\"titan-names\\",\\"42\\"]")');
    expect(err.problems[0].kind).toBe('unknown-target');
  });

  it('reports why a place that exists cannot be navigated to', async () => {
    const err = await failure(new FakeViewer(), 'gotoPlace "[\\"titan-names\\",\\"43\\"]"');
    expect(err.problems[0]).toMatchObject({ kind: 'failed', message: 'gotoPlace: frame mismatch' });
  });

  it('toggles an imagery layer and sets its opacity', async () => {
    const host = new FakeViewer();
    await run(host, ['showImagery Titan radar on', 'setImageryOpacity Titan radar 0.5'].join('\n'));
    expect(host.imagery.Titan.layers[1]).toMatchObject({ visible: true, opacity: 0.5 });
  });

  it('sets imagery interpolation by layer ID and validates the mode', async () => {
    const host = new FakeViewer();
    await run(host, 'setImageryInterpolation Titan radar nearest');
    expect(host.getImagery('Titan')?.layers[1].interpolation).toBe('nearest');
    expect(() => parse('setImageryInterpolation Titan radar cubic')).toThrow(/unknown interpolation "cubic"/);
    expect((await failure(host, 'setImageryInterpolation Titan iss nearest')).message).toContain('"iss" has fixed interpolation');
  });

  it('names the layers there are when the layer is wrong, and the object when that is', async () => {
    const host = new FakeViewer();
    expect((await failure(host, 'showImagery Titan radr on')).message).toBe('line 1: showImagery: no imagery layer "radr" on Titan (did you mean "radar"?)');
    expect((await failure(host, 'showImagery Titam radar on')).message).toBe('line 1: showImagery: no object named "Titam" (did you mean "Titan"?)');
    expect((await failure(host, 'showImagery Saturn radar on')).message).toBe('line 1: showImagery: Saturn has no streamed imagery');
  });

  it('keeps the base layer on', async () => {
    const err = await failure(new FakeViewer(), 'showImagery Titan iss off');
    expect(err.message).toBe('line 1: showImagery: "iss" is the base layer and stays on');
  });

  it('refuses an opacity out of range as the viewer refusing it', async () => {
    const err = await failure(new FakeViewer(), 'setImageryOpacity Titan radar 2');
    expect(err.message).toBe('line 1: setImageryOpacity: the viewer refused Titan radar 2');
  });
});
