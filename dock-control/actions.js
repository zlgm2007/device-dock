'use strict';

// Shared action validation + keycode map for every provider.

const KEYCODES = {
  home: 3,
  back: 4,
  recents: 187,
  power: 26,
  volume_up: 24,
  volume_down: 25,
  enter: 66,
  delete: 67,
  menu: 82,
  search: 84,
  tab: 61,
  wakeup: 224,
  sleep: 223,
};

const KEY_LABELS = {
  home: '主页',
  back: '返回',
  recents: '多任务',
  power: '电源',
  volume_up: '音量+',
  volume_down: '音量-',
  enter: '回车',
  delete: '删除',
};

const PACKAGE_RE = /^[a-zA-Z][a-zA-Z0-9_]*(\.[a-zA-Z0-9_]+)+$/;

function bad(message) {
  const err = new Error(message);
  err.status = 400;
  return err;
}

function finiteInt(value, name) {
  const n = Number(value);
  if (!Number.isInteger(n)) throw bad(`${name} 必须是整数`);
  return n;
}

function finiteNumber(value, name) {
  const n = Number(value);
  if (!Number.isFinite(n)) throw bad(`${name} 必须是数字`);
  return n;
}

/**
 * Escape text for `adb shell input text`.
 * Spaces become %s; shell metacharacters get a backslash so the device shell
 * never interprets them.
 */
function escapeInputText(text) {
  let out = '';
  for (const ch of String(text)) {
    if (ch === ' ') out += '%s';
    else if (/[a-zA-Z0-9._\-\u4e00-\u9fff]/.test(ch)) out += ch;
    else out += '\\' + ch;
  }
  return out;
}

function validateAction(input, device) {
  if (!input || typeof input !== 'object') throw bad('缺少操作参数');
  const type = String(input.type || '');
  const props = (device && device.props) || {};

  switch (type) {
    case 'tap': {
      const x = finiteInt(input.x, 'x');
      const y = finiteInt(input.y, 'y');
      if (x < 0 || y < 0) throw bad('坐标不能为负数');
      if (props.width && x > props.width) throw bad(`x 超出屏幕宽度 ${props.width}`);
      if (props.height && y > props.height) throw bad(`y 超出屏幕高度 ${props.height}`);
      return { type, x, y };
    }
    case 'swipe': {
      const x1 = finiteInt(input.x1, 'x1');
      const y1 = finiteInt(input.y1, 'y1');
      const x2 = finiteInt(input.x2, 'x2');
      const y2 = finiteInt(input.y2, 'y2');
      let duration = input.duration === undefined ? 300 : finiteInt(input.duration, 'duration');
      duration = Math.min(3000, Math.max(80, duration));
      if ([x1, y1, x2, y2].some((v) => v < 0)) throw bad('坐标不能为负数');
      return { type, x1, y1, x2, y2, duration };
    }
    case 'key': {
      const raw = input.key;
      if (typeof raw === 'string' && KEYCODES[raw] !== undefined) {
        return { type, key: raw, code: KEYCODES[raw] };
      }
      const n = Number(raw);
      if (Number.isInteger(n) && n >= 0 && n <= 300) {
        const named = Object.keys(KEYCODES).find((k) => KEYCODES[k] === n);
        return { type, key: named || String(n), code: n };
      }
      throw bad(`不支持的按键：${raw}`);
    }
    case 'text': {
      if (typeof input.text !== 'string') throw bad('text 必须是字符串');
      const text = input.text.replace(/[\r\n\t]+/g, ' ').trim();
      if (!text) throw bad('输入文字不能为空');
      if (text.length > 300) throw bad('输入文字最多 300 个字符');
      return { type, text };
    }
    case 'launch': {
      const pkg = String(input.package || '');
      if (!PACKAGE_RE.test(pkg)) throw bad('包名格式不正确');
      return { type, package: pkg };
    }
    case 'reset': {
      const mode = String(input.mode || 'home');
      if (!['home', 'reboot', 'package'].includes(mode)) throw bad('不支持的 reset 模式');
      if (mode === 'package') {
        const pkg = String(input.package || '');
        if (!PACKAGE_RE.test(pkg)) throw bad('清理应用数据需要合法的包名');
        return { type, mode, package: pkg };
      }
      return { type, mode };
    }
    default:
      throw bad(`不支持的操作类型：${type || '(空)'}`);
  }
}

function describeAction(action) {
  switch (action.type) {
    case 'tap':
      return `点击 (${action.x}, ${action.y})`;
    case 'swipe':
      return `滑动 (${action.x1}, ${action.y1}) → (${action.x2}, ${action.y2}) ${action.duration}ms`;
    case 'key':
      return `按键 ${KEY_LABELS[action.key] || action.key}`;
    case 'text':
      return `输入「${action.text.slice(0, 24)}${action.text.length > 24 ? '…' : ''}」`;
    case 'launch':
      return `启动 ${action.package}`;
    case 'reset':
      if (action.mode === 'home') return '重置：回到桌面';
      if (action.mode === 'reboot') return '重置：重启设备';
      return `重置：清除 ${action.package} 数据`;
    default:
      return action.type;
  }
}

module.exports = {
  KEYCODES,
  KEY_LABELS,
  PACKAGE_RE,
  escapeInputText,
  validateAction,
  describeAction,
};
