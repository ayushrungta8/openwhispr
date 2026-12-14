const test = require("node:test");
const assert = require("node:assert/strict");
const Module = require("node:module");
const React = require("react");
const { renderToStaticMarkup } = require("react-dom/server");

global.React = React;

const originalLoad = Module._load;
Module._load = function loadWithTranslationStub(request, parent, isMain) {
  if (request === "react-i18next") {
    return { useTranslation: () => ({ t: (key) => key }) };
  }
  return originalLoad.call(this, request, parent, isMain);
};
const { ActivationModeSelector } = require("../../src/components/ui/ActivationModeSelector.tsx");
Module._load = originalLoad;

test("an unsupported Hold option stays explained while Tap remains usable", () => {
  const markup = renderToStaticMarkup(
    React.createElement(ActivationModeSelector, {
      value: "tap",
      onChange: () => undefined,
      pushDisabledReason: "Choose a hotkey with a non-modifier key.",
    })
  );
  const buttons = markup.match(/<button[^>]*>/g);

  assert.equal(buttons.length, 2);
  assert.doesNotMatch(buttons[0], /disabled/);
  assert.match(buttons[1], /disabled/);
  assert.match(buttons[1], /title="Choose a hotkey with a non-modifier key\."/);
  assert.match(buttons[1], /aria-label="common\.hold: Choose a hotkey with a non-modifier key\."/);
});

test("macOS selector exposes Hybrid mode alongside Tap and Hold and explains unsupported keys", () => {
  const enabledMarkup = renderToStaticMarkup(
    React.createElement(ActivationModeSelector, {
      value: "hybrid",
      onChange: () => undefined,
      showHybrid: true,
    })
  );
  const enabledButtons = enabledMarkup.match(/<button[^>]*>/g);
  assert.equal(enabledButtons.length, 3);
  assert.match(enabledButtons[2], /aria-pressed="true"/);

  const disabledMarkup = renderToStaticMarkup(
    React.createElement(ActivationModeSelector, {
      value: "tap",
      onChange: () => undefined,
      showHybrid: true,
      hybridDisabledReason: "Hybrid mode requires a standalone macOS key.",
    })
  );
  const disabledButtons = disabledMarkup.match(/<button[^>]*>/g);
  assert.equal(disabledButtons.length, 3);
  assert.match(disabledButtons[2], /disabled/);
  assert.match(disabledButtons[2], /title="Hybrid mode requires a standalone macOS key\."/);
});
