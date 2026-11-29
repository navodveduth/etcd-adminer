import { afterEach, expect, it, vi } from 'vitest';
import { copyText } from './clipboard';

const originalExec = Object.getOwnPropertyDescriptor(document, 'execCommand');

afterEach(() => {
  vi.unstubAllGlobals();

  if (originalExec) {
    Object.defineProperty(document, 'execCommand', originalExec);
  } else {
    delete document.execCommand;
  }

  document.body.replaceChildren();
  document.getSelection()?.removeAllRanges();
});

function fallback(implementation) {
  const command = vi.fn(implementation);

  Object.defineProperty(document, 'execCommand', { configurable: true, value: command });

  return command;
}

it('uses the modern API when available without creating a temporary field', async () => {
  const writeText = vi.fn().mockResolvedValue(undefined);

  vi.stubGlobal('navigator', { clipboard: { writeText } });

  const command = fallback(() => {
    return true;
  });

  await copyText('/exact/key\t日本語\nvalue');
  expect(writeText).toHaveBeenCalledWith('/exact/key\t日本語\nvalue');
  expect(command).not.toHaveBeenCalled();
  expect(document.querySelector('textarea')).toBeNull();
});

it('copies on HTTP with a transient field and restores dialog focus and input selection', async () => {
  vi.stubGlobal('navigator', {});

  const dialog = document.createElement('div');

  dialog.setAttribute('role', 'dialog');

  const input = document.createElement('input');

  input.value = 'untouched draft';
  dialog.append(input);
  document.body.append(dialog);
  input.focus();
  input.setSelectionRange(2, 8, 'backward');

  const text = '  /exact/日本語"\\key\t\nline two  ';
  const command = fallback(() => {
    const field = document.activeElement;

    expect(field.tagName).toBe('TEXTAREA');
    expect(field.parentElement).toBe(dialog);
    expect(field.value).toBe(text);
    expect(field.selectionStart).toBe(0);
    expect(field.selectionEnd).toBe(text.length);

    return true;
  });

  await copyText(text);
  expect(command).toHaveBeenCalledWith('copy');
  expect(document.activeElement).toBe(input);
  expect(input.value).toBe('untouched draft');

  expect([input.selectionStart, input.selectionEnd, input.selectionDirection]).toEqual([
    2,
    8,
    'backward',
  ]);

  expect(document.querySelector('textarea')).toBeNull();
});

it('falls back when the modern API rejects and supports empty values', async () => {
  const writeText = vi.fn().mockRejectedValue(new Error('permission denied'));

  vi.stubGlobal('navigator', { clipboard: { writeText } });

  const command = fallback(() => {
    expect(document.activeElement.value).toBe('');

    return true;
  });

  await copyText('');
  expect(command).toHaveBeenCalledWith('copy');
  expect(document.querySelector('textarea')).toBeNull();
});

it('restores the selected page text after fallback copy', async () => {
  vi.stubGlobal('navigator', {});

  const content = document.createElement('p');

  content.textContent = 'Selected page text';
  document.body.append(content);

  const range = document.createRange();

  range.selectNodeContents(content);
  document.getSelection().addRange(range);

  fallback(() => {
    return true;
  });

  await copyText('/key');
  expect(document.getSelection().toString()).toBe('Selected page text');
});

it.each([false, 'throw', 'missing'])(
  'reports failure and cleans up when fallback is %s',
  async (mode) => {
    vi.stubGlobal('navigator', {});

    if (mode !== 'missing') {
      fallback(() => {
        if (mode === 'throw') {
          throw new Error('blocked');
        }

        return false;
      });
    }

    await expect(copyText('/key')).rejects.toThrow();
    expect(document.querySelector('textarea')).toBeNull();
  },
);
