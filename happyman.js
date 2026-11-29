'use strict';
/**
 * Standalone entry point for the HAPPYMAN role. Own files only — does not
 * touch the craft/money/kit roles. Driven by bus/happyman-local/*.json so it
 * can be tested without the web UI or GitHub Actions.
 *
 *   node happyman.js bubblez99
 *   echo '{"text":"cycle","stamp":1}' > bus/happyman-local/cmd.json
 */
const fs = require('node:fs');
const path = require('node:path');

process.env.MC_VERSION = process.env.MC_VERSION || '26.1.2';

const config = require('./config');
const workflow = require('./lib/workflow');
const happyman = require('./lib/happyman');
const invis = require('./lib/invis');
const bus = require('./lib/bus');

const username = process.argv[2] || (process.env.MC_BOTS || '').split(',')[0] || 'bubblez99';
// Happyman does not trade — it only tracks. Disable the money loop for this
// process without changing the shared config file.
config.money.autoStart = false;

const state = workflow.start({
  ...config.server,
  username,
  mode: 'happyman',
  workflow: { ...config.workflow, autoAcceptRules: true, lootExact: [], lootIncludes: [] },
  accountsFile: config.accountsFile,
  registerPassword: config.registerPassword
});

const LOCAL = path.join(__dirname, 'bus', 'happyman-local');
fs.mkdirSync(LOCAL, { recursive: true });
const STATE = path.join(LOCAL, 'state.json');
const FEED = path.join(LOCAL, 'feed.json');
const CMD = path.join(LOCAL, 'cmd.json');

function writeState() {
  const h = happyman.attached;
  try {
    fs.writeFileSync(STATE, JSON.stringify({
      ts: Date.now(), phase: state.phase, connected: !!(state.bot && state.bot.entity),
      bot: state.bot?.username || username,
      position: state.bot?.entity?.position?.toString() || null,
      happyman: h ? h.status() : null,
      invis: invis.attached ? invis.attached.status() : null
    }, null, 2));
  } catch {}
}
bus.on('feed', () => {
  try { fs.writeFileSync(FEED, JSON.stringify(bus.recent().slice(-300))); } catch {}
});

// The join workflow consumes the compass, so select the lifesteal server as
// soon as its "Select a Server" GUI appears — before lootWindow closes it.
let pickerSelected = false, hookedBot = null;
setInterval(() => {
  if (!state.bot || state.bot === hookedBot) return;
  hookedBot = state.bot;
  const bot = state.bot;
  bot.on('windowOpen', w => {
    let title = '';
    try { title = JSON.stringify(w.title || ''); } catch {}
    if (!/select a server/i.test(title) || pickerSelected) return;
    pickerSelected = true;
    console.log('[happyman] server picker seen — selecting lifesteal (TNT)');
    setTimeout(async () => {
      await bot.clickWindow(7, 0, 0).catch(err => console.log('[happyman] selector click failed:', err.message));
      console.log('[happyman] lifesteal selector clicked');
    }, 1500);
  });
}, 100);

let attached = false;
let lastStamp = 0;
setInterval(() => {
  writeState();
  if (!attached && state.workflowDone && state.bot) {
    attached = true;
      happyman.attach(state.bot, { owner: process.env.PAY_TO || 'Aoosh1', serverSelected: pickerSelected });
      invis.attach(state.bot, { log: (...a) => console.log('[invis]', ...a) });
      invis.attached.pause(true); // no shop GUI until we have RTP'd into the world
    console.log('[happyman] attached after workflow completion');
  }
  try {
    if (!fs.existsSync(CMD)) return;
    const c = JSON.parse(fs.readFileSync(CMD, 'utf8'));
    if (!c.stamp || c.stamp === lastStamp || !c.text) return;
    lastStamp = c.stamp;
    const text = String(c.text).trim().toLowerCase();
    if (!happyman.attached) return;
    if (text === 'cycle') happyman.attached.runCycle().catch(err => console.log('[happyman] cycle error', err.message));
    else if (text === 'save') happyman.attached.save();
    else if (text === 'invis') invis.attached?.ensure().catch(err => console.log('[invis] error', err.message));
    else if (text.startsWith('goto ')) {
      try {
        const pathfinder = require('mineflayer-pathfinder');
        const { goals } = require('mineflayer-pathfinder');
        if (!state.bot.pathfinder) state.bot.loadPlugin(pathfinder.pathfinder);
        const [, xs, ys, zs] = text.split(/\s+/);
        state.bot.pathfinder.setGoal(new goals.GoalNear(Number(xs), Number(ys), Number(zs), 6));
        console.log(`[happyman] walking to ${xs},${ys},${zs}`);
      } catch (err) { console.log('[happyman] goto error:', err.message); }
    }
    else if (text === 'stopgoto') { try { state.bot.pathfinder?.setGoal(null); } catch {} }
    else console.log('[happyman] unknown command:', text);
  } catch {}
}, 2000);

const { staggeredQuit } = require('./lib/quit');
for (const sig of ['SIGTERM', 'SIGINT']) {
  process.on(sig, () => {
    try { happyman.attached?.stop(); } catch {}
    try { invis.attached?.stop(); } catch {}
    staggeredQuit(state.bot, console.log);
  });
}
console.log(`[happyman] entry up for ${username} (protocol ${config.server.version})`);
