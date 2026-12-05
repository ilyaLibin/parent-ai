// Viewer messages (phone touch or desktop mouse/keyboard) → Chrome DevTools Protocol input calls (pure).

export type NamedKey =
  | 'Enter' | 'Backspace' | 'Tab' | 'Delete' | 'Escape'
  | 'ArrowLeft' | 'ArrowRight' | 'ArrowUp' | 'ArrowDown'
  | 'Home' | 'End' | 'PageUp' | 'PageDown';

export type MouseButton = 'none' | 'left' | 'middle' | 'right';

/** Editing shortcuts (Cmd/Ctrl + key) that Chrome on macOS only honours as editing commands. */
export type Shortcut = 'selectAll' | 'undo' | 'redo' | 'cut' | 'copy';

export type ViewerMsg =
  | { t: 'tap'; x: number; y: number }
  | { t: 'scroll'; dx: number; dy: number; x: number; y: number }
  | { t: 'mouse'; kind: 'move' | 'down' | 'up'; x: number; y: number; button: MouseButton; buttons: number; clicks: number; mods: number }
  | { t: 'text'; text: string }
  | { t: 'key'; key: NamedKey; mods?: number }
  | { t: 'shortcut'; name: Shortcut }
  | { t: 'back' }
  | { t: 'reload' }
  | { t: 'tab'; targetId: string }
  | { t: 'size'; w: number; h: number; dpr: number; mobile?: boolean }
  | { t: 'done' }
  | { t: 'stop' };

export interface CdpCall {
  method: string;
  params: object;
}

/** CDP modifier bits: Alt=1, Ctrl=2, Meta=4, Shift=8. */
const META = 4;

const KEYS: Record<NamedKey, { code: string; vk: number; text?: string }> = {
  Enter: { code: 'Enter', vk: 13, text: '\r' },
  Backspace: { code: 'Backspace', vk: 8 },
  Tab: { code: 'Tab', vk: 9 },
  Delete: { code: 'Delete', vk: 46 },
  Escape: { code: 'Escape', vk: 27 },
  ArrowLeft: { code: 'ArrowLeft', vk: 37 },
  ArrowUp: { code: 'ArrowUp', vk: 38 },
  ArrowRight: { code: 'ArrowRight', vk: 39 },
  ArrowDown: { code: 'ArrowDown', vk: 40 },
  Home: { code: 'Home', vk: 36 },
  End: { code: 'End', vk: 35 },
  PageUp: { code: 'PageUp', vk: 33 },
  PageDown: { code: 'PageDown', vk: 34 },
};

const SHORTCUTS: Record<Shortcut, { key: string; vk: number; shift?: boolean }> = {
  selectAll: { key: 'a', vk: 65 },
  undo: { key: 'z', vk: 90 },
  redo: { key: 'z', vk: 90, shift: true },
  cut: { key: 'x', vk: 88 },
  copy: { key: 'c', vk: 67 },
};

const MOUSE_TYPES = { move: 'mouseMoved', down: 'mousePressed', up: 'mouseReleased' } as const;

/** `scale` converts viewer coordinates to page CSS pixels. */
export function toCdp(msg: ViewerMsg, scale: number): CdpCall[] {
  switch (msg.t) {
    case 'tap': {
      const base = { x: msg.x * scale, y: msg.y * scale, button: 'left', clickCount: 1 };
      return [
        { method: 'Input.dispatchMouseEvent', params: { type: 'mousePressed', ...base } },
        { method: 'Input.dispatchMouseEvent', params: { type: 'mouseReleased', ...base } },
      ];
    }
    case 'scroll':
      return [{
        method: 'Input.dispatchMouseEvent',
        params: { type: 'mouseWheel', x: msg.x * scale, y: msg.y * scale, deltaX: msg.dx * scale, deltaY: msg.dy * scale },
      }];
    case 'mouse': {
      const type = MOUSE_TYPES[msg.kind];
      if (!type) return [];
      return [{
        method: 'Input.dispatchMouseEvent',
        params: { type, x: msg.x * scale, y: msg.y * scale, button: msg.button, buttons: msg.buttons | 0, clickCount: msg.clicks | 0, modifiers: msg.mods | 0 },
      }];
    }
    case 'text':
      return msg.text ? [{ method: 'Input.insertText', params: { text: msg.text } }] : [];
    case 'key': {
      const k = Object.hasOwn(KEYS, msg.key) ? KEYS[msg.key] : undefined;
      if (!k) return [];
      const base = { key: msg.key, code: k.code, windowsVirtualKeyCode: k.vk, nativeVirtualKeyCode: k.vk, modifiers: msg.mods ?? 0 };
      return [
        { method: 'Input.dispatchKeyEvent', params: k.text ? { type: 'keyDown', ...base, text: k.text } : { type: 'rawKeyDown', ...base } },
        { method: 'Input.dispatchKeyEvent', params: { type: 'keyUp', ...base } },
      ];
    }
    case 'shortcut': {
      const s = Object.hasOwn(SHORTCUTS, msg.name) ? SHORTCUTS[msg.name] : undefined;
      if (!s) return [];
      const base = {
        key: s.key, code: `Key${s.key.toUpperCase()}`, windowsVirtualKeyCode: s.vk, nativeVirtualKeyCode: s.vk,
        modifiers: META | (s.shift ? 8 : 0),
      };
      return [
        { method: 'Input.dispatchKeyEvent', params: { type: 'rawKeyDown', ...base, commands: [msg.name] } },
        { method: 'Input.dispatchKeyEvent', params: { type: 'keyUp', ...base } },
      ];
    }
    case 'back':
      return [{ method: 'Runtime.evaluate', params: { expression: 'history.back()' } }];
    case 'reload':
      return [{ method: 'Page.reload', params: {} }];
    default:
      return [];
  }
}
