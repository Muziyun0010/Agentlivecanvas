export function attachComposerInput(composerCard, input, composerPulse, signal) {
  let caretMirror;
  let inputPointerTime = -Infinity;

  function pulseAtComposerPoint(clientX, clientY, strength) {
    const box = composerCard.getBoundingClientRect();
    if (!box.width || !box.height) return;
    // Keep the origin anchored to the bottom of the card while the top moves.
    const x = Math.max(0, Math.min(1, (clientX - box.left) / box.width));
    const y = Math.max(0, Math.min(box.height, box.bottom - clientY));
    composerPulse(x, y, strength);
  }

  function pulseAtCaret(strength) {
    if (!composerPulse || input.disabled || document.hidden || !input.clientWidth) return;
    const offset = input.selectionDirection === "backward" ? input.selectionStart : input.selectionEnd;
    if (!Number.isInteger(offset)) return;
    if (!caretMirror) {
      caretMirror = document.createElement("div");
      caretMirror.style.cssText = "position:fixed;inset:0 auto auto 0;visibility:hidden;pointer-events:none;"
        + "box-sizing:border-box;margin:0;border:0;overflow:hidden;contain:layout style paint";
      caretMirror.setAttribute("aria-hidden", "true");
      caretMirror.append(document.createTextNode(""));
      document.body.append(caretMirror);
    }
    const style = getComputedStyle(input);
    for (const property of ["padding", "font", "lineHeight", "letterSpacing", "wordSpacing", "tabSize",
      "textAlign", "textIndent", "textTransform", "direction", "unicodeBidi", "whiteSpace", "overflowWrap", "wordBreak"]) {
      caretMirror.style[property] = style[property];
    }
    caretMirror.style.width = input.clientWidth + "px";
    const text = caretMirror.firstChild;
    // The last blank line needs a zero-width character to acquire a layout box.
    text.data = input.value + (!input.value || input.value.endsWith("\n") ? "\u200b" : "");
    const range = document.createRange();
    range.setStart(text, offset);
    range.collapse(true);
    const caret = range.getBoundingClientRect();
    const box = input.getBoundingClientRect();
    const x = Math.max(0, Math.min(input.clientWidth, caret.left - input.scrollLeft));
    const y = Math.max(0, Math.min(input.clientHeight, caret.top + caret.height * 0.5 - input.scrollTop));
    pulseAtComposerPoint(box.left + input.clientLeft + x, box.top + input.clientTop + y, strength);
  }

  composerCard.addEventListener("pointerdown", (event) => {
    if (!composerPulse || !event.isPrimary || event.button !== 0 || document.hidden || composerCard.hidden || input.disabled
      || event.target.closest(":disabled")) return;
    if (event.target === input) inputPointerTime = event.timeStamp;
    pulseAtComposerPoint(event.clientX, event.clientY, 0.72);
  }, { signal });
  input.addEventListener("focus", (event) => {
    // Pointer focus already has the click's pulse. Keyboard focus uses the caret.
    if (event.timeStamp - inputPointerTime > 100) pulseAtCaret(0.72);
  }, { signal });
  input.addEventListener("input", () => pulseAtCaret(0.62), { signal });
  signal.addEventListener("abort", () => caretMirror?.remove(), { once: true });
}
