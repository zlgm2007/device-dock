'use strict';

// Shared constants for the simulated Android device (state machine + SVG renderer).

const W = 1080;
const H = 2340;
const NAV_Y = 2170;

const SCREEN_NAMES = {
  home: '桌面',
  notes: '备忘录',
  calc: '计算器',
  settings: '设置',
  clock: '时钟',
  recents: '最近任务',
};

const APPS = [
  { id: 'notes', name: '备忘录', glyph: '✎', color: '#f59e0b', screen: 'notes', col: 0, row: 0, pkg: 'com.devicedock.demo.notes' },
  { id: 'calc', name: '计算器', glyph: '±', color: '#38bdf8', screen: 'calc', col: 1, row: 0, pkg: 'com.devicedock.demo.calc' },
  { id: 'settings', name: '设置', glyph: '⚙', color: '#94a3b8', screen: 'settings', col: 2, row: 0, pkg: 'com.devicedock.demo.settings' },
  { id: 'clock', name: '时钟', glyph: '◷', color: '#22c55e', screen: 'clock', col: 3, row: 0, pkg: 'com.devicedock.demo.clock' },
  { id: 'gallery', name: '相册', glyph: '▣', color: '#a78bfa', screen: null, col: 0, row: 1, pkg: 'com.devicedock.demo.gallery' },
  { id: 'browser', name: '浏览器', glyph: '◎', color: '#fb7185', screen: null, col: 1, row: 1, pkg: 'com.devicedock.demo.browser' },
];

const CALC_ROWS = [
  ['C', '⌫', '%', '÷'],
  ['7', '8', '9', '×'],
  ['4', '5', '6', '−'],
  ['1', '2', '3', '+'],
  ['±', '0', '.', '='],
];
const CALC_X = 54;
const CALC_Y = 760;
const CALC_W = 226;
const CALC_H = 200;
const CALC_GAP = 18;

function esc(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function pad2(n) {
  return String(n).padStart(2, '0');
}

function wrapText(text, perLine) {
  const lines = [];
  for (const para of String(text).split('\n')) {
    if (!para) {
      lines.push('');
      continue;
    }
    for (let i = 0; i < para.length; i += perLine) lines.push(para.slice(i, i + perLine));
  }
  return lines;
}

module.exports = {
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
};
