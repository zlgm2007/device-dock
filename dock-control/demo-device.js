'use strict';

// A simulated Android-like device. State machine only — SVG drawing lives in
// demo-render.js. It lets the MVP prove the full link → lease → screen →
// control → audit loop when no physical phone is attached.

const { W, H, NAV_Y, SCREEN_NAMES, APPS, CALC_ROWS, CALC_X, CALC_Y, CALC_W, CALC_H, CALC_GAP } = require('./demo-shared');

class DemoDevice {
  constructor() {
    this.serial = 'DEMO-0001';
    this.props = {
      model: 'DeviceDock Demo Phone',
      brand: 'DeviceDock',
      androidVersion: '15',
      sdk: '35',
      width: W,
      height: H,
      battery: { level: 86, charging: true },
    };
    this.bootAt = Date.now();
    this.reset(false);
  }

  reset(byUser = true) {
    this.power = true;
    this.screen = 'home';
    this.stack = [];
    this.recent = [];
    this.notes = '';
    this.notesFocused = false;
    this.calc = { display: '0', acc: null, op: null, fresh: true };
    this.volume = 7;
    this.toastInfo = null;
    this.lastTap = null;
    this.lastAction = '设备启动';
    this.actions = 0;
    if (byUser) this.toast('演示设备已重置，回到桌面');
  }

  record(action) {
    this.actions += 1;
    this.lastAction = action;
  }

  toast(text) {
    this.toastInfo = { text, at: Date.now() };
  }

  async action(action) {
    switch (action.type) {
      case 'tap':
        return this.tap(action.x, action.y);
      case 'swipe':
        return this.swipe(action.x1, action.y1, action.x2, action.y2, action.duration);
      case 'key':
        return this.onKey(action.key);
      case 'text':
        return this.onText(action.text);
      case 'launch': {
        const app = APPS.find((a) => a.pkg === action.package);
        if (!app) {
          this.toast(`未安装 ${action.package}`);
          return `未安装 ${action.package}（演示设备仅内置 6 个应用）`;
        }
        this.launchApp(app);
        return `启动 ${app.name}`;
      }
      case 'reset': {
        if (action.mode === 'reboot') {
          this.bootAt = Date.now();
          this.reset(false);
          this.lastAction = 'reboot';
          this.toast('演示设备已重启');
          return '演示设备已重启';
        }
        if (action.mode === 'package') {
          this.reset(false);
          this.lastAction = `pm clear ${action.package}`;
          this.toast(`已清除 ${action.package} 数据`);
          return `已清除 ${action.package} 数据（演示）`;
        }
        this.record('reset home');
        this.open('home');
        this.toast('已回到桌面');
        return '已回到桌面';
      }
      default:
        throw Object.assign(new Error(`不支持的操作：${action.type}`), { status: 400 });
    }
  }

  tap(x, y) {
    this.record(`tap ${x} ${y}`);
    if (!this.power) {
      this.power = true;
      this.toast('已点亮屏幕');
      return '点亮屏幕';
    }
    this.lastTap = { x, y, at: Date.now() };
    if (y >= NAV_Y) {
      if (x < 360) this.goBack();
      else if (x < 720) this.open('home');
      else this.open('recents');
      return `导航栏 (${x}, ${y})`;
    }
    if (this.screen === 'home') return this.tapHome(x, y);
    if (this.screen === 'notes') return this.tapNotes(x, y);
    if (this.screen === 'calc') return this.tapCalc(x, y);
    if (this.screen === 'settings') return this.tapSettings(x, y);
    if (this.screen === 'clock') {
      if (x < 160 && y < 260) this.goBack();
      return '时钟';
    }
    if (this.screen === 'recents') return this.tapRecents(x, y);
    return 'tap';
  }

  swipe(x1, y1, x2, y2, duration) {
    this.record(`swipe ${x1} ${y1} → ${x2} ${y2}`);
    if (!this.power) {
      this.power = true;
      this.toast('已点亮屏幕');
      return '点亮屏幕';
    }
    const dx = x2 - x1;
    const dy = y2 - y1;
    if (this.screen === 'home') {
      if (dx < -160) this.toast('左滑：第 2 屏（演示无内容）');
      else if (dx > 160) this.toast('右滑：已在首页');
      else if (dy < -160) this.toast('上滑：应用抽屉（演示）');
      else this.toast('桌面滑动');
    } else if (this.screen === 'notes') {
      this.toast(dy < 0 ? '备忘录：向上滚动' : '备忘录：向下滚动');
    } else {
      this.toast(`${SCREEN_NAMES[this.screen]}：滑动 ${Math.round(duration)}ms`);
    }
    return `swipe ${dx},${dy}`;
  }

  onKey(key) {
    this.record(`key ${key}`);
    if (key === 'power') {
      this.power = !this.power;
      this.toast(this.power ? '屏幕已点亮' : '屏幕已关闭');
      return this.power ? '点亮屏幕' : '关闭屏幕';
    }
    if (!this.power) {
      this.power = true;
      this.toast('已点亮屏幕');
      return '点亮屏幕';
    }
    switch (key) {
      case 'home':
        this.open('home');
        this.toast('回到桌面');
        return '回到桌面';
      case 'back':
        this.goBack();
        return '返回';
      case 'recents':
        this.open('recents');
        return '最近任务';
      case 'volume_up':
        this.volume = Math.min(15, this.volume + 1);
        this.toast(`媒体音量 ${this.volume}`);
        return `音量 ${this.volume}`;
      case 'volume_down':
        this.volume = Math.max(0, this.volume - 1);
        this.toast(`媒体音量 ${this.volume}`);
        return `音量 ${this.volume}`;
      case 'enter':
        if (this.screen === 'notes') {
          this.notes += '\n';
          this.notesFocused = true;
        } else this.toast('回车');
        return '回车';
      case 'delete':
        if (this.screen === 'notes') {
          this.notes = this.notes.slice(0, -1);
          this.notesFocused = true;
        } else this.toast('删除');
        return '删除';
      default:
        this.toast(`按键 ${key}（演示设备未处理）`);
        return `按键 ${key}`;
    }
  }

  onText(text) {
    this.record(`text "${text.slice(0, 30)}"`);
    if (!this.power) this.power = true;
    if (this.screen === 'notes') {
      this.notes = (this.notes + text).slice(0, 400);
      this.notesFocused = true;
      this.toast('已写入备忘录');
      return `写入备忘录 ${text.length} 字`;
    }
    this.toast('先打开「备忘录」再输入文字');
    return '当前界面不接收文字（请先打开备忘录）';
  }

  open(screen) {
    if (screen === 'recents') {
      this.screen = 'recents';
      return;
    }
    if (screen === this.screen) return;
    if (this.screen !== 'recents' && this.screen !== 'home' && screen !== 'home') this.stack.push(this.screen);
    if (screen === 'home') this.stack = [];
    this.screen = screen;
    if (screen !== 'home') {
      this.recent = [screen, ...this.recent.filter((s) => s !== screen)].slice(0, 3);
    }
    this.notesFocused = false;
    this.toast(`打开「${SCREEN_NAMES[screen]}」`);
  }

  goBack() {
    if (this.screen === 'home') {
      this.toast('已在桌面');
      return;
    }
    const prev = this.stack.pop() || 'home';
    if (prev === 'recents') {
      this.screen = 'home';
      return;
    }
    this.screen = prev;
    this.toast(`返回「${SCREEN_NAMES[prev]}」`);
  }

  launchApp(app) {
    if (!app.screen) {
      this.toast(`${app.name} 未在演示设备中安装`);
      return;
    }
    this.open(app.screen);
  }

  tapHome(x, y) {
    for (const app of APPS) {
      const cx = 135 + app.col * 270;
      const cy = 560 + app.row * 300;
      if (Math.abs(x - cx) <= 130 && Math.abs(y - cy) <= 140) {
        this.launchApp(app);
        return `桌面图标 ${app.name}`;
      }
    }
    this.toast('空白区域');
    return '桌面空白处';
  }

  tapNotes(x, y) {
    if (x < 160 && y < 250) {
      this.goBack();
      return '备忘录返回';
    }
    this.notesFocused = true;
    this.toast('备忘录已聚焦，用输入框发送文字');
    return '聚焦备忘录';
  }

  tapCalc(x, y) {
    if (x < 160 && y < 250) {
      this.goBack();
      return '计算器返回';
    }
    for (let r = 0; r < CALC_ROWS.length; r += 1) {
      for (let c = 0; c < 4; c += 1) {
        const bx = CALC_X + c * (CALC_W + CALC_GAP);
        const by = CALC_Y + r * (CALC_H + CALC_GAP);
        if (x >= bx && x <= bx + CALC_W && y >= by && y <= by + CALC_H) {
          const key = CALC_ROWS[r][c];
          this.pressCalc(key);
          return `计算器按键 ${key}`;
        }
      }
    }
    return '计算器空白处';
  }

  pressCalc(key) {
    const c = this.calc;
    const show = (v) => {
      if (v === '错误') c.display = '错误';
      else if (Number.isFinite(v)) c.display = String(Number(parseFloat(v.toPrecision(10))));
      else c.display = '错误';
    };
    if (key === 'C') {
      this.calc = { display: '0', acc: null, op: null, fresh: true };
      return;
    }
    if (c.display === '错误' && key !== 'C') {
      this.calc = { display: '0', acc: null, op: null, fresh: true };
    }
    if (key === '⌫') {
      c.display = c.display.length > 1 ? c.display.slice(0, -1) : '0';
      return;
    }
    if (key === '±') {
      if (c.display !== '0' && c.display !== '错误') {
        c.display = c.display.startsWith('-') ? c.display.slice(1) : `-${c.display}`;
      }
      return;
    }
    if (key === '%') {
      const v = parseFloat(c.display);
      if (Number.isFinite(v)) show(v / 100);
      return;
    }
    if (key === '.') {
      if (c.fresh) {
        c.display = '0.';
        c.fresh = false;
      } else if (!c.display.includes('.')) c.display += '.';
      return;
    }
    if (/^\d$/.test(key)) {
      if (c.fresh) {
        c.display = key;
        c.fresh = false;
      } else if (c.display === '0') c.display = key;
      else if (c.display.replace('-', '').length < 12) c.display += key;
      return;
    }
    if (['+', '−', '×', '÷'].includes(key)) {
      if (c.op && !c.fresh) {
        const res = this.applyCalc(c.acc, parseFloat(c.display), c.op);
        show(res);
        c.acc = Number.isFinite(res) ? res : 0;
      } else {
        c.acc = parseFloat(c.display) || 0;
      }
      c.op = key;
      c.fresh = true;
      return;
    }
    if (key === '=') {
      if (!c.op) return;
      const res = this.applyCalc(c.acc, parseFloat(c.display), c.op);
      show(res);
      c.acc = null;
      c.op = null;
      c.fresh = true;
    }
  }

  applyCalc(a, b, op) {
    if (op === '+') return a + b;
    if (op === '−') return a - b;
    if (op === '×') return a * b;
    if (op === '÷') return b === 0 ? NaN : a / b;
    return b;
  }

  tapSettings(x, y) {
    if (x < 160 && y < 250) {
      this.goBack();
      return '设置返回';
    }
    if (x >= 140 && x <= 940 && y >= 1740 && y <= 1890) {
      this.reset(true);
      return '重置演示设备';
    }
    return '设置';
  }

  tapRecents(x, y) {
    if (x >= 340 && x <= 740 && y >= 1700 && y <= 1830) {
      this.recent = [];
      this.toast('已清除全部最近任务');
      return '清除最近任务';
    }
    for (let i = 0; i < this.recent.length; i += 1) {
      const top = 330 + i * 430;
      if (x >= 80 && x <= 1000 && y >= top && y <= top + 360) {
        const target = this.recent[i];
        this.stack = [];
        this.open(target);
        return `切换到 ${SCREEN_NAMES[target]}`;
      }
    }
    return '最近任务空白处';
  }
}

module.exports = { DemoDevice, DEMO_SERIAL: 'DEMO-0001' };
