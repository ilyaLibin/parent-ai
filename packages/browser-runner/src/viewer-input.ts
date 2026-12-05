// Phone viewer messages → Chrome DevTools Protocol input calls (pure).

export type ViewerMsg =
  | { t: 'tap'; x: number; y: number }
  | { t: 'scroll'; dx: number; dy: number; x: number; y: number }
  | { t: 'text'; text: string }
  | { t: 'key'; key: 'Enter' | 'Backspace' | 'Tab' }
  | { t: 'back' }
  | { t: 'tab'; targetId: string }
  | { t: 'size'; w: number; h: number; dpr: number }
  | { t: 'done' }
  | { t: 'stop' };

export interface CdpCall {
  method: string;
  params: object;
}

const KEYS = {
  Enter: { code: 'Enter', vk: 13, text: '\r' },
  Backspace: { code: 'Backspace', vk: 8, text: undefined },
  Tab: { code: 'Tab', vk: 9, text: undefined },
} as const;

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
    case 'text':
      return msg.text ? [{ method: 'Input.insertText', params: { text: msg.text } }] : [];
    case 'key': {
      const k = KEYS[msg.key];
      if (!k) return [];
      const base = { key: msg.key, code: k.code, windowsVirtualKeyCode: k.vk, nativeVirtualKeyCode: k.vk };
      return [
        { method: 'Input.dispatchKeyEvent', params: { type: 'keyDown', ...base, ...(k.text ? { text: k.text } : {}) } },
        { method: 'Input.dispatchKeyEvent', params: { type: 'keyUp', ...base } },
      ];
    }
    case 'back':
      return [{ method: 'Runtime.evaluate', params: { expression: 'history.back()' } }];
    default:
      return [];
  }
}
