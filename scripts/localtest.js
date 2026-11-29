'use strict';
/**
 * FAST LOCAL TEST HARNESS — run the crafty bot on this machine against the
 * real server, driven by plain files in bus/local/. No GitHub round-trip, so
 * code changes are testable in seconds instead of a ~15min CI restart.
 *
 *   node scripts/localtest.js start   # launch bot (background, writes logs)
 *   node scripts/localtest.js cmd "/kitstage workarea"
 *   node scripts/localtest.js feed 40          # last 40 feed lines
 *   node scripts/localtest.js status
 *   node scripts/localtest.js stop
 *
 * Never logs credentials. Only use on servers you're allowed to automate.
 */
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const LOCAL = path.join(ROOT, 'bus', process.env.LOCAL_DIR || 'local');
const CMD = path.join(LOCAL, 'cmd.json');
const STATE = path.join(LOCAL, 'state.json');
const FEED = path.join(LOCAL, 'feed.json');
const LOG = path.join(LOCAL, 'bot.log');
const PID = path.join(LOCAL, 'bot.pid');

fs.mkdirSync(LOCAL, { recursive: true });

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

function setupEnv() {
  process.env.MC_HOST = process.env.MC_HOST || 'fkas.online';
  process.env.MC_PORT = process.env.MC_PORT || '25565';
  process.env.MC_VERSION = process.env.MC_VERSION || '1.20.1';
  // LOCAL_BOT lets the harness drive a different account (e.g. a money bot
  // funding the kit bot) without changing the production bot list.
  process.env.MC_BOTS = process.env.LOCAL_BOT || 'craftymasterhah';
  process.env.MC_KIT_BOTS = process.env.LOCAL_KIT === '1' ? process.env.MC_BOTS
    : (process.env.LOCAL_BOT ? '' : 'craftymasterhah');
  process.env.PAY_TO = process.env.PAY_TO || 'Aoosh1';
  process.env.NO_WEBUI = '1';
  process.env.MC_LOCAL_TEST = '1'; // stable session: no 2s join drop, no restart watcher
  process.env.NO_OPEN = '1';
  process.env.MC_SLOT = process.env.MC_SLOT || '6';
  // Local runs mirror production exactly (including the 2s first-join drop).
  // The speedup comes from restarting in seconds instead of via CI.
}

async function runBot() {
  setupEnv();
  const config = require(path.join(ROOT, 'config'));
  const workflow = require(path.join(ROOT, 'lib', 'workflow'));
  const bus = require(path.join(ROOT, 'lib', 'bus'));
  const money = require(path.join(ROOT, 'lib', 'money'));

  const botName = process.env.MC_BOTS.split(',')[0];
  const botOptions = config.bots[botName] || { username: botName, mode: process.env.MC_KIT_BOTS ? 'kit' : 'money' };
  const wf = { ...config.workflow };

  const state = workflow.start({
    ...config.server,
    ...botOptions,
    workflow: wf,
    accountsFile: config.accountsFile,
    registerPassword: config.registerPassword
  });

  // Feed -> local file (plain JSON, no encryption needed on localhost).
  const feed = bus.recent();
  bus.on('feed', () => {
    try { fs.writeFileSync(FEED, JSON.stringify(bus.recent().slice(-300))); } catch {}
  });

  let lastCmdStamp = 0;
  setInterval(() => {
    // State snapshot.
    const b = state.bot;
    try {
      fs.writeFileSync(STATE, JSON.stringify({
        ts: Date.now(), phase: state.phase,
        connected: !!(b && b.entity),
        pos: b && b.entity ? b.entity.position.toString() : null
      }));
    } catch {}
    // Command polling.
    try {
      if (!fs.existsSync(CMD)) return;
      const c = JSON.parse(fs.readFileSync(CMD, 'utf8'));
      if (c.stamp && c.stamp !== lastCmdStamp && c.text) {
        lastCmdStamp = c.stamp;
        console.log('[local] cmd:', c.text);
        Promise.resolve(state.executeCommand(c.text)).catch(err =>
          console.log('[local] cmd error:', err.message));
      }
    } catch {}
  }, 1500);
  console.log('[local] harness up — watching', CMD);
}

const cmd = process.argv[2] || 'status';

if (cmd === 'start') {
  // Re-exec detached so it survives this shell; redirect output to log.
  const { spawn } = require('node:child_process');
  const out = fs.openSync(LOG, 'a');
  const child = spawn(process.execPath, [__filename, '_run'], {
    cwd: ROOT, detached: true, stdio: ['ignore', out, out]
  });
  child.unref();
  fs.writeFileSync(PID, String(child.pid));
  console.log('started pid', child.pid, 'log', LOG);
} else if (cmd === '_run') {
  runBot();
} else if (cmd === 'stop') {
  if (fs.existsSync(PID)) {
    const pid = Number(fs.readFileSync(PID, 'utf8'));
    try { process.kill(pid, 'SIGTERM'); console.log('sent SIGTERM to', pid); }
    catch (e) { console.log('no process', pid, e.code); }
    fs.unlinkSync(PID);
  } else console.log('no pid file');
} else if (cmd === 'cmd') {
  const text = process.argv.slice(3).join(' ');
  if (!text) { console.log('usage: localtest cmd "<command>"'); process.exit(1); }
  fs.writeFileSync(CMD, JSON.stringify({ text, stamp: Date.now() }));
  console.log('queued:', text);
} else if (cmd === 'status') {
  if (fs.existsSync(STATE)) console.log(JSON.stringify(JSON.parse(fs.readFileSync(STATE, 'utf8')), null, 2));
  else console.log('no state yet');
} else if (cmd === 'feed') {
  const n = Number(process.argv[3] || 40);
  if (fs.existsSync(FEED)) {
    const f = JSON.parse(fs.readFileSync(FEED, 'utf8'));
    for (const e of f.slice(-n)) console.log(new Date(e.ts).toISOString().slice(11, 19), e.type, e.text.replace(/^\d\d:\d\d:\d\d \| /, '').slice(0, 130));
  } else console.log('no feed yet');
} else if (cmd === 'log') {
  const n = Number(process.argv[3] || 40);
  if (fs.existsSync(LOG)) {
    const lines = fs.readFileSync(LOG, 'utf8').split('\n').filter(Boolean);
    console.log(lines.slice(-n).join('\n'));
  } else console.log('no log yet');
} else {
  console.log('usage: localtest start|stop|cmd|status|feed|log');
}
