const PUSH_HOLD_DURATION_MS = 150;
const HYBRID_PREPARE_DELAY_MS = 120;
const HYBRID_HOLD_THRESHOLD_MS = 250;
const HYBRID_DOUBLE_TAP_WINDOW_MS = 350;
const POST_STOP_COOLDOWN_MS = 300;

/**
 * State machine for macOS standalone native dictation keys (LeftControl,
 * RightOption/Control/Command/Shift, Globe/Fn, MouseButton4/5).
 *
 * Supports:
 * - "tap": single press toggles dictation start/stop
 * - "push": hold (> 150ms) to talk, release to stop
 * - "hybrid": Wispr-Flow-style unified mode:
 *     - Hold (> 250ms without chord interruption) -> Hold-to-Talk, release stops
 *     - Double-tap (two short taps within 350ms) -> locks hands-free; next press stops
 *     - Single short tap -> no-op (cancels cleanly without leaving mic open)
 *     - Chord interruption (regular key or extra modifier) -> cancels immediately
 */
function createMacNativeDictationController({
  windowManager,
  textEditMonitor,
  debugLogger,
  now = () => Date.now(),
  setTimer = (fn, ms) => setTimeout(fn, ms),
  clearTimer = (id) => {
    if (typeof clearTimeout === "function") clearTimeout(id);
  },
} = {}) {
  let state = "idle";
  let activeKey = null;
  let prepared = false;
  let pressToken = 0;
  let prepareTimer = null;
  let holdTimer = null;
  let tapWindowTimer = null;
  let lastTapReleaseTime = 0;
  let lastStopTime = 0;
  let handsFreeStartedAt = 0;
  let suppressNextUpKey = null;
  let pendingTargetPidPromise = null;

  function clearTimers() {
    if (prepareTimer !== null) {
      clearTimer(prepareTimer);
      prepareTimer = null;
    }
    if (holdTimer !== null) {
      clearTimer(holdTimer);
      holdTimer = null;
    }
    if (tapWindowTimer !== null) {
      clearTimer(tapWindowTimer);
      tapWindowTimer = null;
    }
  }

  function reset() {
    clearTimers();
    pressToken += 1;
    state = "idle";
    activeKey = null;
    prepared = false;
    lastTapReleaseTime = 0;
    lastStopTime = 0;
    handsFreeStartedAt = 0;
    suppressNextUpKey = null;
    pendingTargetPidPromise = null;
  }

  function handleExternalDictationStop() {
    if (state === "hybrid_hands_free") {
      clearTimers();
      pressToken += 1;
      state = "idle";
      activeKey = null;
      prepared = false;
      handsFreeStartedAt = 0;
      lastTapReleaseTime = 0;
      lastStopTime = now();
    }
  }

  function prepareForPress() {
    if (prepared) return;
    prepared = true;
    windowManager.showDictationPanel({
      reposition: true,
      targetPidPromise: pendingTargetPidPromise,
    });
    windowManager.sendPrepareDictation();
  }

  function startHoldPress(key, holdDelayMs, { delayPrepare }) {
    const t = now();
    if (t - lastStopTime < POST_STOP_COOLDOWN_MS) {
      debugLogger?.debug?.("[MacNative] Ignored — post-stop cooldown active", { key });
      return;
    }

    clearTimers();
    suppressNextUpKey = null;
    const token = ++pressToken;
    activeKey = key;
    prepared = false;
    pendingTargetPidPromise = textEditMonitor?.captureTargetPid?.();

    if (delayPrepare) {
      state = "hybrid_pressing";
      prepareTimer = setTimer(() => {
        if (pressToken !== token || state !== "hybrid_pressing") return;
        prepareTimer = null;
        prepareForPress();
      }, HYBRID_PREPARE_DELAY_MS);
    } else {
      state = "push_pressing";
      prepareForPress();
    }

    const expectedState = state;
    const targetRecordingState = delayPrepare ? "hybrid_hold_recording" : "push_recording";
    holdTimer = setTimer(() => {
      if (pressToken !== token || state !== expectedState) return;
      holdTimer = null;
      if (!prepared) {
        prepareForPress();
      }
      state = targetRecordingState;
      debugLogger?.debug?.("[MacNative] Starting dictation (hold)", { key, state });
      windowManager.sendStartDictation();
    }, holdDelayMs);
  }

  function handleDown(key, activationMode) {
    if (!key) return;

    if (activationMode !== "push" && activationMode !== "hybrid") {
      windowManager.sendToggleDictation();
      return;
    }

    if (activationMode === "push") {
      if (state !== "idle" && activeKey !== key) return;
      if (state === "push_pressing" || state === "push_recording") return;
      startHoldPress(key, PUSH_HOLD_DURATION_MS, { delayPrepare: false });
      return;
    }

    // Hybrid mode
    if (state === "hybrid_hands_free") {
      const lifecycle = windowManager.getDictationLifecycleState?.();
      if (lifecycle === "idle" && now() - handsFreeStartedAt > 500) {
        handleExternalDictationStop();
      } else {
        clearTimers();
        pressToken += 1;
        state = "idle";
        activeKey = null;
        prepared = false;
        handsFreeStartedAt = 0;
        lastTapReleaseTime = 0;
        lastStopTime = now();
        suppressNextUpKey = key;
        debugLogger?.debug?.("[MacNative] Stopping dictation (hybrid hands-free stop)", { key });
        windowManager.sendStopDictation();
        return;
      }
    }

    if (state === "hybrid_waiting_second_tap") {
      clearTimers();
      const t = now();
      if (
        activeKey === key &&
        lastTapReleaseTime > 0 &&
        t - lastTapReleaseTime <= HYBRID_DOUBLE_TAP_WINDOW_MS
      ) {
        suppressNextUpKey = null;
        const token = ++pressToken;
        state = "hybrid_second_pressing";
        activeKey = key;
        prepared = false;
        pendingTargetPidPromise = textEditMonitor?.captureTargetPid?.();

        prepareTimer = setTimer(() => {
          if (pressToken !== token || state !== "hybrid_second_pressing") return;
          prepareTimer = null;
          prepareForPress();
        }, HYBRID_PREPARE_DELAY_MS);

        holdTimer = setTimer(() => {
          if (pressToken !== token || state !== "hybrid_second_pressing") return;
          holdTimer = null;
          if (!prepared) {
            prepareForPress();
          }
          state = "hybrid_hold_recording";
          lastTapReleaseTime = 0;
          debugLogger?.debug?.("[MacNative] Starting dictation (hybrid second-press hold)", {
            key,
          });
          windowManager.sendStartDictation();
        }, HYBRID_HOLD_THRESHOLD_MS);
        return;
      }

      // Expired or different key — start fresh.
      state = "idle";
      activeKey = null;
      lastTapReleaseTime = 0;
    }

    if (state !== "idle") {
      return;
    }

    startHoldPress(key, HYBRID_HOLD_THRESHOLD_MS, { delayPrepare: true });
  }

  function handleUp(key, activationMode) {
    if (!key) return;

    if (suppressNextUpKey === key) {
      suppressNextUpKey = null;
      return;
    }

    if (activationMode !== "push" && activationMode !== "hybrid") {
      return;
    }

    if (activeKey && activeKey !== key) {
      return;
    }

    if (activationMode === "push") {
      if (state !== "push_pressing" && state !== "push_recording") {
        debugLogger?.debug?.("[MacNative] Release without a registered press — ignored", { key });
        return;
      }
      clearTimers();
      pressToken += 1;
      const wasRecording = state === "push_recording";
      state = "idle";
      activeKey = null;
      prepared = false;
      pendingTargetPidPromise = null;
      lastStopTime = now();
      if (wasRecording) {
        debugLogger?.debug?.("[MacNative] Stopping dictation (push release)", { key });
        windowManager.sendStopDictation();
      } else {
        windowManager.sendCancelDictationPreparation();
        windowManager.hideDictationPanel();
      }
      return;
    }

    // Hybrid mode release
    if (state === "hybrid_hold_recording") {
      clearTimers();
      pressToken += 1;
      state = "idle";
      activeKey = null;
      prepared = false;
      pendingTargetPidPromise = null;
      lastTapReleaseTime = 0;
      lastStopTime = now();
      debugLogger?.debug?.("[MacNative] Stopping dictation (hybrid hold release)", { key });
      windowManager.sendStopDictation();
      return;
    }

    if (state === "hybrid_pressing") {
      clearTimers();
      const token = ++pressToken;
      if (prepared) {
        windowManager.sendCancelDictationPreparation();
        windowManager.hideDictationPanel();
        prepared = false;
      }
      state = "hybrid_waiting_second_tap";
      lastTapReleaseTime = now();
      tapWindowTimer = setTimer(() => {
        if (pressToken !== token || state !== "hybrid_waiting_second_tap") return;
        tapWindowTimer = null;
        state = "idle";
        activeKey = null;
        pendingTargetPidPromise = null;
        lastTapReleaseTime = 0;
      }, HYBRID_DOUBLE_TAP_WINDOW_MS);
      return;
    }

    if (state === "hybrid_second_pressing") {
      clearTimers();
      pressToken += 1;
      state = "hybrid_hands_free";
      lastTapReleaseTime = 0;
      handsFreeStartedAt = now();
      if (!prepared) {
        prepareForPress();
      }
      pendingTargetPidPromise = null;
      debugLogger?.debug?.("[MacNative] Locking hands-free dictation (hybrid double-tap)", {
        key,
      });
      windowManager.sendStartDictation();
    }
  }

  function handleInterrupted(key) {
    const targetKey = key || activeKey;
    if (!targetKey || activeKey !== targetKey) return;

    if (
      state !== "push_pressing" &&
      state !== "push_recording" &&
      state !== "hybrid_pressing" &&
      state !== "hybrid_hold_recording" &&
      state !== "hybrid_second_pressing"
    ) {
      return;
    }

    clearTimers();
    pressToken += 1;
    const wasRecording = state === "push_recording" || state === "hybrid_hold_recording";
    const wasPrepared = prepared;
    state = "idle";
    activeKey = null;
    prepared = false;
    pendingTargetPidPromise = null;
    lastTapReleaseTime = 0;
    suppressNextUpKey = targetKey;
    if (wasRecording) {
      lastStopTime = now();
    }

    debugLogger?.debug?.("[MacNative] Key chord interrupted active/pending press", {
      key: targetKey,
      wasRecording,
      wasPrepared,
    });

    if (wasRecording) {
      windowManager.sendCancelDictation();
    } else if (wasPrepared) {
      windowManager.sendCancelDictationPreparation();
      windowManager.hideDictationPanel();
    }
  }

  return {
    handleDown,
    handleUp,
    handleInterrupted,
    handleExternalDictationStop,
    reset,
    getState: () => ({
      state,
      activeKey,
      prepared,
      lastTapReleaseTime,
    }),
  };
}

module.exports = {
  createMacNativeDictationController,
  PUSH_HOLD_DURATION_MS,
  HYBRID_PREPARE_DELAY_MS,
  HYBRID_HOLD_THRESHOLD_MS,
  HYBRID_DOUBLE_TAP_WINDOW_MS,
  POST_STOP_COOLDOWN_MS,
};
