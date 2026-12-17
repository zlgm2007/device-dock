'use strict';

// SVG renderer for the simulated device. Reads public fields of DemoDevice.

const {
  W,
  H,
  NAV_Y,
  SCREEN_NAMES,
  APPS,
  CALC_ROWS,
  CALC_X,
  CALC_Y,
  CALC_W,
  CALC_H,
  CALC_GAP,
  esc,
  pad2,
  wrapText,
} = require('./demo-shared');

function statusBar(d, now) {
  const time = `${pad2(now.getHours())}:${pad2(now.getMinutes())}`;
  const level = d.props.battery.level;
  return `
    <rect x="0" y="0" width="${W}" height="100" fill="#0b1220"/>
    <text x="64" y="68" font-size="40" font-weight="600" fill="#f8fafc">${time}</text>
    <text x="${W - 240}" y="68" font-size="36" fill="#e2e8f0">${level}%</text>
    <rect x="${W - 168}" y="34" width="76" height="40" rx="10" fill="none" stroke="#cbd5e1" stroke-width="4"/>
    <rect x="${W - 160}" y="42" width="${Math.round(60 * (level / 100))}" height="24" rx="4" fill="#34d399"/>
    <rect x="${W - 88}" y="46" width="8" height="16" rx="3" fill="#cbd5e1"/>
    <text x="${W - 330}" y="68" font-size="38" fill="#fbbf24">⚡</text>`;
}

function navBar() {
  const color = '#cbd5e1';
  return `
    <rect x="0" y="${NAV_Y}" width="${W}" height="${H - NAV_Y}" fill="#0b1220"/>
    <path d="M 300 2236 L 252 2262 L 300 2288 Z" fill="${color}"/>
    <circle cx="540" cy="2262" r="26" fill="none" stroke="${color}" stroke-width="6"/>
    <rect x="786" y="2236" width="48" height="52" rx="8" fill="none" stroke="${color}" stroke-width="6"/>`;
}

function overlay(d, now) {
  const parts = [];
  if (d.lastTap && now - d.lastTap.at < 500) {
    const p = (now - d.lastTap.at) / 500;
    parts.push(
      `<circle cx="${d.lastTap.x}" cy="${d.lastTap.y}" r="${Math.round(28 + 90 * p)}" fill="none" stroke="#38bdf8" stroke-width="10" opacity="${(1 - p).toFixed(2)}"/>`,
    );
  }
  if (d.toastInfo && now - d.toastInfo.at < 2600) {
    const text = d.toastInfo.text;
    const width = Math.min(960, Math.max(260, text.length * 40 + 96));
    const x = Math.round((W - width) / 2);
    parts.push(`
      <rect x="${x}" y="1940" width="${width}" height="104" rx="52" fill="#0f172a" opacity="0.94"/>
      <text x="${W / 2}" y="2008" text-anchor="middle" font-size="38" fill="#f8fafc">${esc(text)}</text>`);
  }
  return parts.join('\n');
}

function homeScreen(d, now) {
  const hh = pad2(now.getHours());
  const mm = pad2(now.getMinutes());
  const week = ['星期日', '星期一', '星期二', '星期三', '星期四', '星期五', '星期六'][now.getDay()];
  const date = `${now.getMonth() + 1}月${now.getDate()}日 ${week}`;
  const icons = APPS.map((app) => {
    const cx = 135 + app.col * 270;
    const cy = 560 + app.row * 300;
    return `
      <rect x="${cx - 78}" y="${cy - 78}" width="156" height="156" rx="38" fill="${app.color}"/>
      <rect x="${cx - 78}" y="${cy - 78}" width="156" height="156" rx="38" fill="#ffffff" opacity="0.12"/>
      <text x="${cx}" y="${cy + 22}" text-anchor="middle" font-size="76" fill="#ffffff">${app.glyph}</text>
      <text x="${cx}" y="${cy + 132}" text-anchor="middle" font-size="36" fill="#e2e8f0">${app.name}</text>`;
  }).join('\n');
  return `
    <defs>
      <linearGradient id="wall" x1="0" y1="0" x2="1" y2="1">
        <stop offset="0" stop-color="#1e1b4b"/>
        <stop offset="0.55" stop-color="#172554"/>
        <stop offset="1" stop-color="#0b1220"/>
      </linearGradient>
      <radialGradient id="glow" cx="0.8" cy="0.15" r="0.7">
        <stop offset="0" stop-color="#8b5cf6" stop-opacity="0.55"/>
        <stop offset="1" stop-color="#8b5cf6" stop-opacity="0"/>
      </radialGradient>
    </defs>
    <rect x="0" y="100" width="${W}" height="${NAV_Y - 100}" fill="url(#wall)"/>
    <rect x="0" y="100" width="${W}" height="${NAV_Y - 100}" fill="url(#glow)"/>
    <text x="80" y="310" font-size="150" font-weight="300" fill="#f8fafc">${hh}:${mm}</text>
    <text x="86" y="386" font-size="42" fill="#cbd5e1">${date}</text>
    ${icons}
    <text x="${W / 2}" y="2090" text-anchor="middle" font-size="32" fill="#94a3b8">DeviceDock 演示设备 · 最近操作：${esc(d.lastAction)}</text>`;
}

function notesScreen(d) {
  const lines = wrapText(d.notes || '', 19);
  let body;
  if (!d.notes) {
    body = `
      <text x="112" y="450" font-size="46" fill="#94a3b8">点击这里，然后用输入框</text>
      <text x="112" y="524" font-size="46" fill="#94a3b8">发送文字或按物理键盘输入…</text>`;
  } else {
    const shown = lines.slice(-12);
    body = shown
      .map(
        (line, i) =>
          `<text x="112" y="${450 + i * 68}" font-size="46" fill="#0f172a">${esc(line)}${i === shown.length - 1 ? '<tspan fill="#f59e0b">▍</tspan>' : ''}</text>`,
      )
      .join('\n');
  }
  const stroke = d.notesFocused ? '#f59e0b' : '#e2e8f0';
  return `
    <rect x="0" y="100" width="${W}" height="${NAV_Y - 100}" fill="#f1f5f9"/>
    <rect x="0" y="100" width="${W}" height="150" fill="#f59e0b"/>
    <path d="M 82 152 L 46 182 L 82 212" fill="none" stroke="#ffffff" stroke-width="8" stroke-linecap="round" stroke-linejoin="round"/>
    <text x="170" y="196" font-size="56" font-weight="600" fill="#ffffff">备忘录</text>
    <rect x="56" y="320" width="968" height="1040" rx="36" fill="#ffffff" stroke="${stroke}" stroke-width="6"/>
    ${body}
    <text x="112" y="1440" font-size="34" fill="#94a3b8">${d.notes.length} / 400 字 · 右侧输入框发送 → adb input text</text>
    <rect x="56" y="1500" width="968" height="230" rx="36" fill="#e2e8f0"/>
    <text x="112" y="1580" font-size="38" font-weight="600" fill="#334155">键盘（演示）</text>
    <text x="112" y="1650" font-size="34" fill="#64748b">键盘快捷键：Enter 换行 · Backspace 删除</text>
    <text x="112" y="1700" font-size="34" fill="#64748b">按键：Back(返回) · Home(主页) · 输入框发送文本</text>`;
}

function calcScreen(d) {
  const buttons = [];
  for (let r = 0; r < CALC_ROWS.length; r += 1) {
    for (let c = 0; c < 4; c += 1) {
      const key = CALC_ROWS[r][c];
      const bx = CALC_X + c * (CALC_W + CALC_GAP);
      const by = CALC_Y + r * (CALC_H + CALC_GAP);
      const isOp = ['÷', '×', '−', '+', '='].includes(key);
      const isFn = ['C', '⌫', '%', '±'].includes(key);
      const fill = key === '=' ? '#38bdf8' : isOp ? '#1d4ed8' : isFn ? '#334155' : '#1e293b';
      buttons.push(`
        <rect x="${bx}" y="${by}" width="${CALC_W}" height="${CALC_H}" rx="44" fill="${fill}"/>
        <text x="${bx + CALC_W / 2}" y="${by + CALC_H / 2 + 24}" text-anchor="middle" font-size="72" fill="#f8fafc">${key}</text>`);
    }
  }
  const fontSize = d.calc.display.length > 8 ? 88 : 132;
  return `
    <rect x="0" y="100" width="${W}" height="${NAV_Y - 100}" fill="#0b1220"/>
    <path d="M 82 152 L 46 182 L 82 212" fill="none" stroke="#e2e8f0" stroke-width="8" stroke-linecap="round" stroke-linejoin="round"/>
    <text x="170" y="196" font-size="52" font-weight="600" fill="#f8fafc">计算器</text>
    <text x="${W - 60}" y="640" text-anchor="end" font-size="${fontSize}" font-weight="300" fill="#f8fafc">${esc(d.calc.display)}</text>
    <text x="${W - 64}" y="720" text-anchor="end" font-size="36" fill="#64748b">${d.calc.op ? `${d.calc.acc} ${d.calc.op}` : ''}</text>
    ${buttons.join('\n')}`;
}

function settingsScreen(d, now) {
  const uptimeSec = Math.max(1, Math.round((now.getTime() - d.bootAt) / 1000));
  const rows = [
    ['设备型号', d.props.model],
    ['系统版本', `Android ${d.props.androidVersion} (SDK ${d.props.sdk})`],
    ['屏幕分辨率', `${W} × ${H}`],
    ['电量', `${d.props.battery.level}% · 充电中`],
    ['运行时长', `${Math.floor(uptimeSec / 60)} 分 ${uptimeSec % 60} 秒`],
    ['已执行操作', `${d.actions} 次`],
    ['最近操作', d.lastAction],
  ];
  const cards = rows
    .map(([k, v], i) => {
      const y = 380 + i * 176;
      return `
        <rect x="64" y="${y}" width="952" height="150" rx="32" fill="#ffffff"/>
        <text x="108" y="${y + 62}" font-size="34" fill="#64748b">${k}</text>
        <text x="108" y="${y + 118}" font-size="42" font-weight="600" fill="#0f172a">${esc(v).slice(0, 30)}</text>`;
    })
    .join('\n');
  return `
    <rect x="0" y="100" width="${W}" height="${NAV_Y - 100}" fill="#f1f5f9"/>
    <rect x="0" y="100" width="${W}" height="150" fill="#3b82f6"/>
    <path d="M 82 152 L 46 182 L 82 212" fill="none" stroke="#ffffff" stroke-width="8" stroke-linecap="round" stroke-linejoin="round"/>
    <text x="170" y="196" font-size="56" font-weight="600" fill="#ffffff">设置</text>
    ${cards}
    <rect x="140" y="1740" width="800" height="150" rx="48" fill="#ef4444"/>
    <text x="${W / 2}" y="1834" text-anchor="middle" font-size="50" font-weight="600" fill="#ffffff">重置演示设备</text>`;
}

function clockScreen(now) {
  const hh = pad2(now.getHours());
  const mm = pad2(now.getMinutes());
  const ss = pad2(now.getSeconds());
  const week = ['星期日', '星期一', '星期二', '星期三', '星期四', '星期五', '星期六'][now.getDay()];
  return `
    <rect x="0" y="100" width="${W}" height="${NAV_Y - 100}" fill="#020617"/>
    <path d="M 82 152 L 46 182 L 82 212" fill="none" stroke="#e2e8f0" stroke-width="8" stroke-linecap="round" stroke-linejoin="round"/>
    <text x="170" y="196" font-size="52" fill="#e2e8f0">时钟</text>
    <text x="${W / 2}" y="1080" text-anchor="middle" font-size="220" font-weight="200" fill="#f8fafc">${hh}:${mm}</text>
    <text x="${W / 2}" y="1240" text-anchor="middle" font-size="96" fill="#38bdf8">${ss}</text>
    <text x="${W / 2}" y="1400" text-anchor="middle" font-size="46" fill="#94a3b8">${now.getFullYear()}年${now.getMonth() + 1}月${now.getDate()}日 ${week}</text>`;
}

function recentsScreen(d) {
  const cards = d.recent
    .map((screen, i) => {
      const top = 330 + i * 430;
      return `
        <rect x="80" y="${top}" width="920" height="360" rx="48" fill="#1e293b" stroke="#334155" stroke-width="4"/>
        <text x="140" y="${top + 130}" font-size="60" font-weight="600" fill="#f8fafc">${SCREEN_NAMES[screen]}</text>
        <text x="140" y="${top + 210}" font-size="36" fill="#94a3b8">点击卡片切回该应用</text>
        <rect x="140" y="${top + 250}" width="220" height="16" rx="8" fill="#38bdf8" opacity="0.7"/>`;
    })
    .join('\n');
  const empty = d.recent.length
    ? ''
    : `<text x="${W / 2}" y="900" text-anchor="middle" font-size="48" fill="#64748b">暂无最近任务</text>`;
  return `
    <rect x="0" y="100" width="${W}" height="${NAV_Y - 100}" fill="#0b1220"/>
    <text x="80" y="230" font-size="64" font-weight="600" fill="#f8fafc">最近任务</text>
    ${cards}${empty}
    <rect x="340" y="1700" width="400" height="130" rx="65" fill="#1e293b" stroke="#475569" stroke-width="4"/>
    <text x="${W / 2}" y="1784" text-anchor="middle" font-size="46" fill="#e2e8f0">清除全部</text>`;
}

function renderDemo(d) {
  const now = new Date();
  if (!d.power) {
    return `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">
      <rect width="${W}" height="${H}" fill="#020617"/>
      <text x="${W / 2}" y="${H / 2 - 30}" text-anchor="middle" font-size="64" fill="#475569">屏幕已关闭</text>
      <text x="${W / 2}" y="${H / 2 + 60}" text-anchor="middle" font-size="40" fill="#334155">点击屏幕或按电源键点亮</text>
    </svg>`;
  }
  const body =
    d.screen === 'home'
      ? homeScreen(d, now)
      : d.screen === 'notes'
        ? notesScreen(d)
        : d.screen === 'calc'
          ? calcScreen(d)
          : d.screen === 'settings'
            ? settingsScreen(d, now)
            : d.screen === 'clock'
              ? clockScreen(now)
              : recentsScreen(d);
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" font-family="-apple-system, 'PingFang SC', 'Helvetica Neue', 'Microsoft YaHei', sans-serif">
    ${body}
    ${statusBar(d, now)}
    ${navBar()}
    ${overlay(d, now)}
  </svg>`;
}

module.exports = { renderDemo };
