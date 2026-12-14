const test = require("node:test");
const assert = require("node:assert/strict");
const {
  createMacNativeDictationController,
  HYBRID_PREPARE_DELAY_MS,
  HYBRID_HOLD_THRESHOLD_MS,
  HYBRID_DOUBLE_TAP_WINDOW_MS,
} = require("../../src/helpers/macNativeActivation");

function createHarness() {
  let time = 10_000;
  let nextTimerId = 1;
  const timers = new Map();
  const events = [];
  let lifecycleState = "idle";

  const windowManager = {
    showDictationPanel: ({ reposition, targetPidPromise }) => {
      events.push(["show", reposition, Boolean(targetPidPromise)]);
    },
    hideDictationPanel: () => events.push(["hide"]),
    sendPrepareDictation: () => {
      lifecycleState = "preparing";
      events.push(["prepare"]);
    },
    sendStartDictation: () => {
      lifecycleState = "recording";
      events.push(["start"]);
    },
    sendStopDictation: () => {
      lifecycleState = "processing";
      events.push(["stop"]);
    },
    sendCancelDictation: () => {
      lifecycleState = "idle";
      events.push(["cancel"]);
    },
    sendCancelDictationPreparation: () => {
      lifecycleState = "idle";
      events.push(["cancel-prep"]);
    },
    sendToggleDictation: () => events.push(["toggle"]),
    getDictationLifecycleState: () => lifecycleState,
  };

  let pidCounter = 100;
  const textEditMonitor = {
    captureTargetPid: () => Promise.resolve(++pidCounter),
  };

  const setTimer = (fn, ms) => {
    const id = nextTimerId++;
    timers.set(id, { id, fireAt: time + ms, fn });
    return id;
  };

  const clearTimer = (id) => {
    timers.delete(id);
  };

  function advanceBy(ms) {
    const target = time + ms;
    while (true) {
      let earliest = null;
      for (const timer of timers.values()) {
        if (timer.fireAt <= target && (!earliest || timer.fireAt < earliest.fireAt)) {
          earliest = timer;
        }
      }
      if (!earliest) break;
      timers.delete(earliest.id);
      time = earliest.fireAt;
      earliest.fn();
    }
    time = target;
  }

  const controller = createMacNativeDictationController({
    windowManager,
    textEditMonitor,
    now: () => time,
    setTimer,
    clearTimer,
  });

  return {
    controller,
    events,
    advanceBy,
    setLifecycle: (next) => {
      lifecycleState = next;
    },
  };
}

test("hybrid hold-to-talk prepares at 120ms, starts recording at 250ms, and stops on release", () => {
  const { controller, events, advanceBy } = createHarness();

  controller.handleDown("LeftControl", "hybrid");
  assert.deepEqual(events, []);

  advanceBy(HYBRID_PREPARE_DELAY_MS);
  assert.deepEqual(events, [["show", true, true], ["prepare"]]);

  advanceBy(HYBRID_HOLD_THRESHOLD_MS - HYBRID_PREPARE_DELAY_MS);
  assert.deepEqual(events, [["show", true, true], ["prepare"], ["start"]]);

  advanceBy(800);
  controller.handleUp("LeftControl", "hybrid");
  assert.deepEqual(events, [["show", true, true], ["prepare"], ["start"], ["stop"]]);
  assert.equal(controller.getState().state, "idle");
});

test("hybrid single short tap (< 120ms) never opens mic or leaves recording stuck", () => {
  const { controller, events, advanceBy } = createHarness();

  controller.handleDown("LeftControl", "hybrid");
  advanceBy(70);
  controller.handleUp("LeftControl", "hybrid");
  assert.deepEqual(events, []);
  assert.equal(controller.getState().state, "hybrid_waiting_second_tap");

  advanceBy(HYBRID_DOUBLE_TAP_WINDOW_MS + 10);
  assert.deepEqual(events, []);
  assert.equal(controller.getState().state, "idle");
});

test("hybrid medium tap (between 120ms and 250ms) cancels preparation cleanly on release", () => {
  const { controller, events, advanceBy } = createHarness();

  controller.handleDown("LeftControl", "hybrid");
  advanceBy(HYBRID_PREPARE_DELAY_MS + 30);
  controller.handleUp("LeftControl", "hybrid");

  assert.deepEqual(events, [["show", true, true], ["prepare"], ["cancel-prep"], ["hide"]]);
});

test("hybrid double-tap within 350ms locks hands-free continuous listening and next press stops", () => {
  const { controller, events, advanceBy } = createHarness();

  // Tap 1
  controller.handleDown("LeftControl", "hybrid");
  advanceBy(60);
  controller.handleUp("LeftControl", "hybrid");

  // Tap 2 within window
  advanceBy(120);
  controller.handleDown("LeftControl", "hybrid");
  advanceBy(60);
  controller.handleUp("LeftControl", "hybrid");

  assert.deepEqual(events, [["show", true, true], ["prepare"], ["start"]]);
  assert.equal(controller.getState().state, "hybrid_hands_free");

  // Later, hands stay off keyboard while speaking; next press stops & finishes
  advanceBy(4000);
  controller.handleDown("LeftControl", "hybrid");
  assert.deepEqual(events, [["show", true, true], ["prepare"], ["start"], ["stop"]]);
  assert.equal(controller.getState().state, "idle");

  // Releasing the stop press must not start Tap 1 of a new cycle
  advanceBy(60);
  controller.handleUp("LeftControl", "hybrid");
  assert.equal(controller.getState().state, "idle");
  assert.equal(controller.getState().lastTapReleaseTime, 0);
});

test("chord safety: fast Ctrl+C (< 120ms) aborts without touching mic, even twice in a row", () => {
  const { controller, events, advanceBy } = createHarness();

  // First Ctrl+C
  controller.handleDown("LeftControl", "hybrid");
  advanceBy(40);
  controller.handleInterrupted("LeftControl");
  advanceBy(40);
  controller.handleUp("LeftControl", "hybrid");
  assert.deepEqual(events, []);
  assert.equal(controller.getState().state, "idle");
  assert.equal(controller.getState().lastTapReleaseTime, 0);

  // Rapid second Ctrl+C (100ms later) must NOT look like a double-tap
  advanceBy(100);
  controller.handleDown("LeftControl", "hybrid");
  advanceBy(40);
  controller.handleInterrupted("LeftControl");
  advanceBy(40);
  controller.handleUp("LeftControl", "hybrid");
  assert.deepEqual(events, []);
  assert.equal(controller.getState().state, "idle");

  // Holding LeftControl right after Ctrl+C should still work immediately
  advanceBy(50);
  controller.handleDown("LeftControl", "hybrid");
  advanceBy(HYBRID_HOLD_THRESHOLD_MS);
  assert.deepEqual(events, [["show", true, true], ["prepare"], ["start"]]);
});

test("chord safety: pressing another key during prepare or active hold-to-talk cancels immediately", () => {
  const { controller, events, advanceBy } = createHarness();

  // Interrupted during prepare (between 120ms and 250ms)
  controller.handleDown("LeftControl", "hybrid");
  advanceBy(HYBRID_PREPARE_DELAY_MS + 20);
  controller.handleInterrupted("LeftControl");
  controller.handleUp("LeftControl", "hybrid");
  assert.deepEqual(events, [["show", true, true], ["prepare"], ["cancel-prep"], ["hide"]]);

  events.length = 0;
  // Interrupted during active hold-to-talk (> 250ms)
  controller.handleDown("LeftControl", "hybrid");
  advanceBy(HYBRID_HOLD_THRESHOLD_MS + 50);
  controller.handleInterrupted("LeftControl");
  controller.handleUp("LeftControl", "hybrid");
  assert.deepEqual(events, [["show", true, true], ["prepare"], ["start"], ["cancel"]]);
  assert.equal(controller.getState().state, "idle");
});

test("chord safety: single Ctrl tap followed quickly by Ctrl+C cancels tap 2 cleanly", () => {
  const { controller, events, advanceBy } = createHarness();

  controller.handleDown("LeftControl", "hybrid");
  advanceBy(60);
  controller.handleUp("LeftControl", "hybrid");

  advanceBy(120);
  controller.handleDown("LeftControl", "hybrid");
  advanceBy(40);
  controller.handleInterrupted("LeftControl");
  controller.handleUp("LeftControl", "hybrid");

  assert.deepEqual(events, []);
  assert.equal(controller.getState().state, "idle");
});

test("external stop (e.g. clicking UI Stop) clears hands-free state so next LeftControl starts fresh", () => {
  const { controller, events, advanceBy, setLifecycle } = createHarness();

  controller.handleDown("LeftControl", "hybrid");
  advanceBy(60);
  controller.handleUp("LeftControl", "hybrid");
  advanceBy(100);
  controller.handleDown("LeftControl", "hybrid");
  advanceBy(60);
  controller.handleUp("LeftControl", "hybrid");
  assert.equal(controller.getState().state, "hybrid_hands_free");

  // External stop via UI button or Escape
  setLifecycle("idle");
  controller.handleExternalDictationStop();
  assert.equal(controller.getState().state, "idle");

  // Next hold after cooldown starts a fresh dictation instead of calling stop
  advanceBy(400);
  controller.handleDown("LeftControl", "hybrid");
  advanceBy(HYBRID_HOLD_THRESHOLD_MS);
  assert.equal(events.filter(([name]) => name === "stop").length, 0);
  assert.equal(events.filter(([name]) => name === "start").length, 2);
});
