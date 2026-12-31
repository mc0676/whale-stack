import { createReceiptAttributor } from './matcher.mjs';
import { assertPlainObject, fail, validateTime } from './validate.mjs';

/**
 * Deterministic offline scalar transport & timeline simulator.
 *
 * Executes scripted turn lifecycle, outbound dispatch, delayed/reordered/duplicate
 * receipts, and process restarts against a controllable virtual clock.
 * Strictly scalar metadata only: never performs I/O, network calls, or retries,
 * and never fabricates chat content or native platform events.
 */
export function runOfflineSimulation(timeline, { startMs = 1_700_000_000_000, attributorOptions = {} } = {}) {
  if (!Array.isArray(timeline)) fail('invalid_timeline');
  let clock = validateTime(startMs, 'invalid_time');
  let bootIndex = 0;

  let attributor = createReceiptAttributor({
    ...attributorOptions,
    now: () => clock,
    restartId: attributorOptions.restartId ?? `sim-boot-${bootIndex}`,
  });

  // Sort by scheduled virtual time (stable on original index) to allow declaring
  // delayed/out-of-order deliveries declaratively via `atOffsetMs`.
  const indexed = timeline.map((step, idx) => {
    assertPlainObject(step, 'invalid_step');
    const offset = step.atOffsetMs === undefined ? 0 : validateTime(step.atOffsetMs, 'invalid_time');
    return { idx, at: startMs + offset, step };
  });
  indexed.sort((a, b) => a.at - b.at || a.idx - b.idx);

  const trace = [];
  for (const { idx, at, step } of indexed) {
    clock = at;
    let result;
    switch (step.kind) {
      case 'turn.start':
        result = attributor.registerTurn({ ...step.payload, startedAt: step.payload?.startedAt ?? clock });
        break;
      case 'turn.adopt':
        result = attributor.adoptTurn(step.turnId, { ...step.payload, adoptedAt: step.payload?.adoptedAt ?? clock });
        break;
      case 'turn.end':
        result = attributor.endTurn(step.turnId, { ...step.payload, endedAt: step.payload?.endedAt ?? clock });
        break;
      case 'dispatch':
        result = attributor.registerDispatch({ ...step.payload, dispatchedAt: step.payload?.dispatchedAt ?? clock });
        break;
      case 'receipt':
        result = attributor.recordReceipt({ ...step.payload, observedAt: step.payload?.observedAt ?? clock });
        break;
      case 'reconcile':
        result = attributor.reconcile(clock);
        break;
      case 'sweep':
        result = attributor.sweep(clock);
        break;
      case 'restart': {
        const snapshot = JSON.parse(JSON.stringify(attributor.exportSnapshot(clock)));
        bootIndex += 1;
        attributor = createReceiptAttributor({
          ...attributorOptions,
          now: () => clock,
          restartId: step.restartId ?? `sim-boot-${bootIndex}`,
          snapshot,
        });
        result = Object.freeze({
          ok: true,
          restartId: `sim-boot-${bootIndex}`,
          preservedTurns: snapshot.turns.length,
          preservedDispatches: snapshot.dispatches.length,
        });
        break;
      }
      default:
        fail('unknown_simulation_step', String(step.kind ?? ''));
    }
    trace.push(Object.freeze({
      stepIndex: idx,
      label: typeof step.label === 'string' ? step.label : '',
      kind: step.kind,
      at: clock,
      result,
    }));
  }

  return Object.freeze({
    trace: Object.freeze(trace),
    attributor,
    finalClock: clock,
    stats: attributor.stats(),
    pendingReviews: attributor.listPendingReviews(),
  });
}
