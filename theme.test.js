'use strict';
// node theme.test.js  - checks the theme engine embedded in both panels and the server's preset list
const fs = require('fs'), vm = require('vm'), assert = require('node:assert/strict');
const grab = f => { const s = fs.readFileSync(f, 'utf8'), a = s.indexOf('/*THEME-ENGINE*/'), b = s.indexOf('/*END-THEME-ENGINE*/'); assert.ok(a > 0 && b > a, f + ' has no engine'); return s.slice(a, b); };
const run = f => { const set = {}, doc = { documentElement: { style: { setProperty: (k, v) => { set[k] = v; }, colorScheme: '' } } };
  const ctx = vm.createContext({ document: doc }); vm.runInContext(grab(f) + '\nthis.E={THEMES,themeVars,applyTheme,DEFAULT_THEME,mixHex,lumOf};', ctx); return { E: ctx.E, set, doc }; };
const user = run('user/index.html'), admin = run('admin/index.html');
const NEED = ['bg', 'pn', 'pn2', 'ln', 'cy', 'bl', 'tx', 'mu', 'ok', 'bad', 'wn', 'inp', 'ph', 'glow', 'tabs', 'dbg', 'dtx', 'hero', 'on', 'r'];
let n = 0; const T = (name, c) => { assert.ok(c, name); n++; console.log('PASS ' + name); };

T('both panels ship the identical engine', grab('user/index.html') === grab('admin/index.html'));
const srv = fs.readFileSync('server.js', 'utf8'), ids = /THEME_IDS = \[([^\]]*)\]/.exec(srv)[1].match(/'([a-z]+)'/g).map(x => x.slice(1, -1));
T('server accepts exactly the presets the panels offer', JSON.stringify(ids.sort()) === JSON.stringify(Object.keys(user.E.THEMES).sort()));
for (const id of Object.keys(user.E.THEMES)) {
  const v = user.E.themeVars(id, '', 'md');
  T(`preset "${id}" defines every CSS variable`, NEED.every(k => typeof v[k] === 'string' && v[k].length));
  const bgL = user.E.lumOf(v.bg), txL = user.E.lumOf(v.tx);
  T(`preset "${id}" has readable text on its background (${(Math.max(bgL, txL) + .05) / (Math.min(bgL, txL) + .05) > 7 ? 'AAA' : 'AA'})`, (Math.max(bgL, txL) + .05) / (Math.min(bgL, txL) + .05) >= 7);
  const card = user.E.lumOf(v.pn); T(`preset "${id}" muted text is readable on cards`, (Math.max(card, user.E.lumOf(v.mu)) + .05) / (Math.min(card, user.E.lumOf(v.mu)) + .05) >= 3.2);
}
const acc = user.E.themeVars('midnight', '#ff8800', 'lg');
T('custom accent recolours buttons, highlights and the hero', acc.bl === '#ff8800' && acc.hero.includes('#ff8800') && acc.glow === '#ff880033' && acc.cy !== '#ff8800');
T('button text colour flips for bright accents (contrast)', user.E.themeVars('light', '#facc15', 'md').on === '#0b1220' && user.E.themeVars('light', '#1e3a8a', 'md').on === '#ffffff');
T('bad accent is ignored', user.E.themeVars('light', 'javascript:1', 'md').bl === user.E.THEMES.light.bl);
T('unknown preset falls back to light', user.E.themeVars('nope', '', 'md').bg === user.E.THEMES.light.bg);
T('corner styles map to radii', user.E.themeVars('light', '', 'sm').r === '8px' && user.E.themeVars('light', '', 'lg').r === '26px');
user.E.applyTheme({ preset: 'royal', accent: '#7c3aed', radius: 'lg' });
T('applyTheme writes every variable onto :root and sets the colour scheme', NEED.every(k => user.set['--' + k] !== undefined) && user.doc.documentElement.style.colorScheme === 'dark');
console.log(`\n${n} checks passed - ALL OK`);
