/**
 * Run a parsed program against a host.
 *
 * Two rules, both chosen for the failure they prevent:
 *
 * **Every call is awaited**, so statements land in source order even when the
 * host is async. A `gotoObject` that resolves a frame later must not be
 * overtaken by the `screenshot` on the next line.
 *
 * **The run stops at the first runtime error.** A half-applied scene still
 * renders and still looks plausible — which is exactly how a confident picture
 * of the wrong thing gets baselined.
 */
import type {
  ExecuteOptions,
  ExecutionReport,
  Program,
  ScriptCancelSignal,
  ScriptImage,
  Statement,
  ViewerControl,
} from './contracts.js';
import { ScriptRuntimeError, type ScriptProblem } from './errors.js';
import { suggestionSuffix } from './suggest.js';
import { VERBS, type VerbSpec } from './verbs.js';

/** The argument that named something, when the verb has one and it was given. */
function namedTarget(spec: VerbSpec, statement: Statement): string | undefined {
  if (!spec.resolvesName) return undefined;
  const index = spec.params.findIndex((p) => p.type === spec.resolvesName);
  if (index < 0) return undefined;
  const value = statement.args[index];
  return typeof value === 'string' ? value : undefined;
}

/**
 * What a `false` return means, said as usefully as the host's read side allows.
 *
 * The host returns `false` because it does not know the line number; this is
 * where that becomes a located error with a suggestion drawn from the scene
 * that is actually loaded.
 */
function refusalMessage(spec: VerbSpec, statement: Statement, host: ViewerControl): string {
  const target = namedTarget(spec, statement);
  if (target !== undefined && spec.resolvesName === 'object') {
    const objects = safeList(() => host.listObjects());
    return `${spec.name}: no object named ${JSON.stringify(target)}${suggestionSuffix(target, objects)}`;
  }
  if (target !== undefined && spec.resolvesName === 'viewpoint') {
    const viewpoints = safeList(() => host.listViewpoints());
    return `${spec.name}: no viewpoint named ${JSON.stringify(target)}${suggestionSuffix(target, viewpoints)}`;
  }
  if (target !== undefined && spec.resolvesName === 'activity') return `${spec.name}: no activity with ID ${JSON.stringify(target)}`;
  if (target !== undefined && spec.resolvesName === 'place') {
    // A name typed where a ref belongs is the usual mistake: offer the refs
    // the name finds, rather than a spelling suggestion among refs.
    const found = safeRead(() => host.searchPlaces?.(target, { limit: 3 }) ?? []);
    const hint = found.length ? ` (matching places: ${found.map((p) => `${p.name} on ${p.body} = ${JSON.stringify(p.ref)}`).join('; ')})` : '';
    return `${spec.name}: no place with ref ${JSON.stringify(target)}${hint}`;
  }
  if (target !== undefined && spec.resolvesName === 'imagery') {
    const body = statement.args[spec.params.findIndex((p) => p.type === 'object')];
    if (typeof body === 'string' && !safeList(() => host.listObjects()).includes(body)) {
      return `${spec.name}: no object named ${JSON.stringify(body)}${suggestionSuffix(body, safeList(() => host.listObjects()))}`;
    }
    const layers = typeof body === 'string' ? safeRead(() => host.getImagery?.(body)?.layers ?? []) : [];
    const layer = layers.find((l) => l.id === target);
    if (layer && spec.name === 'setImageryInterpolation' && layer.interpolation === undefined) {
      return `${spec.name}: ${JSON.stringify(target)} has fixed interpolation`;
    }
    if (layer && !layer.optional && spec.name !== 'setImageryInterpolation') return `${spec.name}: ${JSON.stringify(target)} is the base layer and stays on`;
    if (layer) return `${spec.name}: the viewer refused ${statement.text.trim().slice(spec.name.length).trim()}`;
    const ids = layers.map((l) => l.id);
    // No near miss: name the layers that do exist, so the next try can be right.
    const hint = suggestionSuffix(target, ids) || ` (layers: ${ids.join(', ')})`;
    return `${spec.name}: ${ids.length ? `no imagery layer ${JSON.stringify(target)} on ${body}${hint}` : `${body} has no streamed imagery`}`;
  }
  const args = statement.text.trim().slice(spec.name.length).trim();
  return `${spec.name}: the viewer refused${args ? ` ${args}` : ''}`;
}

function safeRead<T>(read: () => readonly T[]): readonly T[] {
  try {
    return read();
  } catch {
    return [];
  }
}

function safeList(read: () => readonly string[]): readonly string[] {
  try {
    return read();
  } catch {
    // A host whose read side throws still deserves a located error for the
    // write that failed; it just does not get a suggestion.
    return [];
  }
}

function isImage(value: unknown): value is ScriptImage {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as ScriptImage).dataUrl === 'string'
  );
}

function isThenable(value: unknown): value is PromiseLike<unknown> {
  return typeof (value as PromiseLike<unknown> | null)?.then === 'function';
}

/** What `untilSettledOrAborted` rejects with when the signal wins. */
const CANCELLED = Symbol('cancelled');

/**
 * Await a host call, unless the signal fires first.
 *
 * Without this, cancellation could only land between statements, and a
 * statement can last as long as the script says: `record on; wait 3600`
 * closed after a minute would keep filming for the other fifty-nine.
 */
function untilSettledOrAborted(value: unknown, signal: ScriptCancelSignal | undefined): Promise<unknown> {
  // A synchronous call has already happened by the time we see its result;
  // reporting it as cancelled would describe a line that did run as one that
  // did not. Only a pending call can be interrupted.
  if (!signal || !isThenable(value)) return Promise.resolve(value);
  if (signal.aborted) return Promise.reject(CANCELLED);
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(CANCELLED);
    signal.addEventListener('abort', onAbort);
    Promise.resolve(value).then(
      (v) => { signal.removeEventListener('abort', onAbort); resolve(v); },
      (e) => { signal.removeEventListener('abort', onAbort); reject(e); },
    );
  });
}

export async function execute(
  program: Program,
  host: ViewerControl,
  opts: ExecuteOptions = {},
): Promise<ExecutionReport> {
  const boundScene = host.getScene?.()?.id;
  const images: ScriptImage[] = [];
  let ran = 0;
  let recording = false;

  /** Build the error for a failing statement, stopping anything the run started. */
  const abort = (statement: Statement, problem: ScriptProblem): ScriptRuntimeError => {
    // A recording that outlives the script that started it writes a video of
    // whatever the user does next and downloads it under the script's name.
    if (recording) {
      try {
        host.record?.(false);
      } catch {
        /* the run is already failing; do not mask its cause */
      }
      recording = false;
    }
    return new ScriptRuntimeError([problem], statement, ran);
  };

  for (const statement of program.statements) {
    // Non-null: `parse` rejects an unknown verb, so a statement can only name
    // one that is in the table.
    const spec = VERBS.get(statement.verb)!;

    // Before announcing the statement, so a consumer streaming a transcript
    // never shows a line as running that never ran. The usual cause is the
    // console that started the run closing, or the scene it was written for
    // being replaced — either way, the remaining lines would drive a viewer
    // nobody is watching the script in.
    if (opts.signal?.aborted) {
      throw abort(statement, {
        kind: 'cancelled',
        line: statement.line,
        verb: spec.name,
        message: 'cancelled before this statement ran',
        text: statement.text,
      });
    }

    if (opts.beforeStatement) {
      try {
        await untilSettledOrAborted(opts.beforeStatement(statement), opts.signal);
      } catch (err) {
        if (err !== CANCELLED) throw err;
      }
      // Held at the gate when Stop came: this statement is the first not to run.
      if (opts.signal?.aborted) {
        throw abort(statement, {
          kind: 'cancelled',
          line: statement.line,
          verb: spec.name,
          message: 'cancelled before this statement ran',
          text: statement.text,
        });
      }
    }

    if (boundScene !== undefined && host.getScene?.()?.id !== boundScene) {
      throw abort(statement, { kind: 'failed', line: statement.line, verb: spec.name, message: 'the scene was replaced or disposed during this script', text: statement.text });
    }
    opts.onStatement?.(statement);

    // An optional method the host did not implement is a capability it does not
    // have. Raising here, at the statement that needed it, is the whole point
    // of declaring capabilities that way: a silent no-op would let a script
    // "succeed" with no recording and no screenshot to show for it.
    if (typeof (host as unknown as Record<string, unknown>)[spec.method] !== 'function') {
      throw abort(statement, {
        kind: 'unsupported',
        line: statement.line,
        verb: spec.name,
        message: `${spec.name} is not supported by this viewer`,
        text: statement.text,
      });
    }

    let result: unknown;
    try {
      result = await untilSettledOrAborted(spec.invoke(host, statement.args, opts.signal), opts.signal);
    } catch (err) {
      if (err === CANCELLED) {
        // `abort` stops a recording this script started — now, not when the
        // abandoned call would have returned.
        throw abort(statement, {
          kind: 'cancelled',
          line: statement.line,
          verb: spec.name,
          message: 'cancelled while this statement was running',
          text: statement.text,
        });
      }
      throw abort(statement, {
        kind: 'failed',
        line: statement.line,
        verb: spec.name,
        message: `${spec.name}: ${err instanceof Error ? err.message : String(err)}`,
        text: statement.text,
      });
    }

    if (result === false) {
      throw abort(statement, {
        kind: 'unknown-target',
        line: statement.line,
        verb: spec.name,
        message: refusalMessage(spec, statement, host),
        text: statement.text,
      });
    }

    if (isImage(result)) images.push(result);
    if (spec.name === 'record') recording = statement.args[0] === true;
    ran++;
  }

  return { ran, images };
}
