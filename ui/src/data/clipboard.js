// Called only from an explicit Copy action. HTTP pages often have no modern
// clipboard API, so keep a local, transient selection-based fallback.
export async function copyText(text) {
  if (navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);

      return;
    } catch {
      // A browser may deny the modern API but still allow a user-triggered copy.
    }
  }

  const active = document.activeElement;
  const inputSelection =
    typeof active?.selectionStart === 'number'
      ? [active.selectionStart, active.selectionEnd, active.selectionDirection]
      : null;
  const selection = document.getSelection();
  const ranges = selection
    ? Array.from({ length: selection.rangeCount }, (_, index) => {
        return selection.getRangeAt(index).cloneRange();
      })
    : [];
  const field = document.createElement('textarea');

  field.value = text;
  field.readOnly = true;
  field.tabIndex = -1;

  Object.assign(field.style, {
    position: 'fixed',
    left: '-9999px',
    top: '0',
    width: '1px',
    height: '1px',
    opacity: '0',
    pointerEvents: 'none',
  });

  // Stay inside an active dialog so its focus trap does not steal selection.
  const parent = active?.closest('[role="dialog"]') ?? document.body;

  try {
    parent.appendChild(field);
    field.focus({ preventScroll: true });
    field.select();
    field.setSelectionRange(0, field.value.length);

    if (!document.execCommand?.('copy')) {
      throw new Error('Clipboard copy unavailable');
    }
  } finally {
    field.remove();

    if (active?.isConnected && typeof active.focus === 'function') {
      active.focus({ preventScroll: true });

      if (inputSelection) {
        active.setSelectionRange(...inputSelection);
      }
    }

    if (selection) {
      selection.removeAllRanges();

      for (const range of ranges) {
        selection.addRange(range);
      }
    }
  }
}
