#!/usr/bin/env node
import {
  readFileSync, writeFileSync, appendFileSync, mkdirSync, readdirSync,
  statSync, unlinkSync, rmdirSync, existsSync, chmodSync, utimesSync, renameSync
} from 'node:fs';
import { execFileSync } from 'node:child_process';
import { dirname, join, parse as parsePath, relative, resolve } from 'node:path';
import { homedir } from 'node:os';
import { slice, lastUuid } from './cursor-slice.mjs';
import { extractTranscript, condense, counts } from './condense.mjs';
import { dumpEvent } from './dump-events.mjs';
import { skippingOrchestrator } from './orchestrator.mjs';

// Everything this hook creates - the log, the sessions dirs, the delta, the
// marker, the condensed transcript, the persisted analyses - carries session
// content. Set the umask before the first mkdir rather than just before the
// condensed write, so no path can land group- or world-readable on a caller
// with the usual 022.
process.umask(0o077);

function cfg(watchdogVar, pluginVar, defaultVal) {
  return process.env[watchdogVar] ?? process.env[pluginVar] ?? defaultVal;
}

// Stop hooks gained hookSpecificOutput.additionalContext in Claude Code 2.1.163,
// rendered as "Stop hook feedback" rather than "Stop hook error". The host sets
// AI_AGENT=claude-code_<maj>-<min>-<patch>_...; without it, assume an older host.
function supportsStopContext() {
  const m = /^claude-code_(\d+)-(\d+)-(\d+)/.exec(process.env.AI_AGENT ?? '');
  if (!m) return false;
  const [maj, min, patch] = m.slice(1).map(Number);
  return maj > 2 || (maj === 2 && (min > 1 || (min === 1 && patch >= 163)));
}

// parseInt('abc') is NaN, and every comparison against NaN is false - so a typo
// in a numeric setting used to silently disable the gate it feeds. Fall back to
// the documented default and say so in the log. Warnings are buffered because
// this runs before the log directory exists.
const CONFIG_WARNINGS = [];
function intCfg(label, raw, defaultVal) {
  const n = parseInt(raw, 10);
  if (Number.isNaN(n)) {
    CONFIG_WARNINGS.push(`CONFIG: ${label}='${raw}' is not a number, using default ${defaultVal}`);
    return defaultVal;
  }
  return n;
}

const LOG_FILE = process.env.CLAUDE_WATCHDOG_LOG ?? join(homedir(), '.claude/logs/claude-watchdog.log');
const MAX_LINES = intCfg('CLAUDE_WATCHDOG_LOG_MAX_LINES', process.env.CLAUDE_WATCHDOG_LOG_MAX_LINES ?? '1000', 1000);
const MIN_TOOL_USES = intCfg('MIN_TOOL_USES', cfg('CLAUDE_WATCHDOG_MIN_TOOL_USES', 'CLAUDE_PLUGIN_OPTION_MIN_TOOL_USES', '15'), 15);
const CONDENSED_MAX_BYTES = intCfg('MAX_TRANSCRIPT_BYTES', cfg('CLAUDE_WATCHDOG_MAX_BYTES', 'CLAUDE_PLUGIN_OPTION_MAX_TRANSCRIPT_BYTES', '51200'), 51200);
const WATCHDOG_TMP = process.env.CLAUDE_WATCHDOG_TMP ?? process.env.CLAUDE_PLUGIN_DATA ?? join(homedir(), '.claude/tmp/claude-watchdog');
const GLOBAL_SESSIONS_DIR = join(WATCHDOG_TMP, 'sessions');
const ANALYSES_DIR = process.env.CLAUDE_WATCHDOG_ANALYSES_DIR ?? join(homedir(), '.claude/logs/claude-watchdog-analyses');
const CURSOR_TTL_DAYS = intCfg('CLAUDE_WATCHDOG_CURSOR_TTL_DAYS', process.env.CLAUDE_WATCHDOG_CURSOR_TTL_DAYS ?? '7', 7);
const COOLDOWN_SECONDS = intCfg('COOLDOWN_SECONDS', cfg('CLAUDE_WATCHDOG_COOLDOWN_SECONDS', 'CLAUDE_PLUGIN_OPTION_COOLDOWN_SECONDS', '600'), 600);
const LOCAL_STORAGE = cfg('CLAUDE_WATCHDOG_LOCAL_SESSION_STORAGE', 'CLAUDE_PLUGIN_OPTION_LOCAL_SESSION_STORAGE', '1');
const INTERACTIVE_RECS = cfg('CLAUDE_WATCHDOG_INTERACTIVE_RECOMMENDATIONS', 'CLAUDE_PLUGIN_OPTION_INTERACTIVE_RECOMMENDATIONS', '0');
const FIX_RECS = cfg('CLAUDE_WATCHDOG_FIX_RECOMMENDATIONS', 'CLAUDE_PLUGIN_OPTION_FIX_RECOMMENDATIONS', '0');
const SELF_CHECK = cfg('CLAUDE_WATCHDOG_SELF_CHECK', 'CLAUDE_PLUGIN_OPTION_SELF_CHECK', '0');
const SKIP_WITH_BG = cfg('CLAUDE_WATCHDOG_SKIP_WITH_BACKGROUND_TASKS', 'CLAUDE_PLUGIN_OPTION_SKIP_WITH_BACKGROUND_TASKS', '1');
const HOLD_INPUT = cfg('CLAUDE_WATCHDOG_HOLD_INPUT', 'CLAUDE_PLUGIN_OPTION_HOLD_INPUT_DURING_ANALYSIS', '0');
const INCLUDE_RULES = cfg('CLAUDE_WATCHDOG_INCLUDE_RULES', 'CLAUDE_PLUGIN_OPTION_INCLUDE_RULES', '1');
const LIGHT_MODES = ['off', 'on', 'both'];
const RAW_LIGHT_MODE = cfg('CLAUDE_WATCHDOG_LIGHT_MODE', 'CLAUDE_PLUGIN_OPTION_LIGHT_MODE', 'off');
if (!LIGHT_MODES.includes(RAW_LIGHT_MODE)) {
  CONFIG_WARNINGS.push(`CONFIG: LIGHT_MODE='${RAW_LIGHT_MODE}' is not one of off, on, both, using off`);
}
const LIGHT_MODE = LIGHT_MODES.includes(RAW_LIGHT_MODE) ? RAW_LIGHT_MODE : 'off';
// Shared with hooks/light-mode.ts, which cannot see CLAUDE_PLUGIN_DATA, so it
// is a fixed path rather than a child of WATCHDOG_TMP.
const LIGHT_DIR = process.env.CLAUDE_WATCHDOG_LIGHT_DIR ?? join(homedir(), '.claude/tmp/claude-watchdog/light');
// The module refreshes its marker at every turn start, so a marker older than
// the sweep age means the module is gone.
const LIGHT_ALIVE_MAX_MS = 120 * 60 * 1000;
// The module consumes a request when the turn completes, seconds after Stop.
const LIGHT_UNCONSUMED_MAX_MS = 120 * 1000;

function log(msg) {
  const ts = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
  appendFileSync(LOG_FILE, `[${ts}] ${msg}\n`);
}

// Trim to 80% of the cap, not to the cap itself. Trimming to exactly MAX_LINES left
// every later run one line over it, so each run rewrote the whole log.
function rotateLog() {
  try {
    const content = readFileSync(LOG_FILE, 'utf8');
    const lines = content.split('\n');
    if (lines.length > MAX_LINES) {
      const kept = lines.slice(-Math.max(1, Math.floor(MAX_LINES * 0.8))).join('\n');
      writeFileSync(LOG_FILE, kept.endsWith('\n') ? kept : kept + '\n');
      log(`LOG ROTATED (was ${lines.length} lines)`);
    }
  } catch { /* file may not exist yet */ }
}

function cleanupSessionsDir(dir) {
  try {
    const entries = readdirSync(dir, { withFileTypes: true });
    const now = Date.now();
    const twoHoursMs = 120 * 60 * 1000;
    const cursorTtlMs = CURSOR_TTL_DAYS * 24 * 60 * 60 * 1000;
    for (const entry of entries) {
      const full = join(dir, entry.name);
      try {
        if (entry.isFile()) {
          const age = now - statSync(full).mtimeMs;
          if (/^(condensed|raw|delta|echo|pending|rules|await|brief|light|alive)-/.test(entry.name) && age > twoHoursMs) {
            unlinkSync(full);
          } else if (/^(cursor|selfcheck)-/.test(entry.name) && age > cursorTtlMs) {
            unlinkSync(full);
          }
        } else if (entry.isDirectory()) {
          if (now - statSync(full).mtimeMs > twoHoursMs) {
            try { rmdirSync(full); } catch { /* non-empty or in use */ }
          }
        }
      } catch { /* skip individual failures */ }
    }
  } catch { /* dir may not exist */ }
}

function capAnalyses() {
  try {
    const files = readdirSync(ANALYSES_DIR)
      .filter(f => f.endsWith('.md'))
      .map(f => ({ name: f, mtime: statSync(join(ANALYSES_DIR, f)).mtimeMs }))
      .sort((a, b) => b.mtime - a.mtime);
    for (const f of files.slice(20)) {
      try { unlinkSync(join(ANALYSES_DIR, f.name)); } catch { /* ignore */ }
    }
  } catch { /* dir may not exist or be empty */ }
}

// git is optional here: a non-repo cwd, a missing binary, a repo with no commits
// and a broken .git all mean "no slice boundary", never a failed hook.
function git(dir, args) {
  try {
    return execFileSync('git', args, {
      cwd: dir, encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch { return null; }
}

const SHA_RE = /^[0-9a-f]{7,64}$/;

function gitHead(dir) {
  const sha = git(dir, ['rev-parse', 'HEAD']);
  return sha && SHA_RE.test(sha) ? sha : null;
}

function gitHasCommit(dir, sha) {
  return git(dir, ['cat-file', '-e', `${sha}^{commit}`]) !== null;
}

// Anchor project-local storage to the project root, not the shell's cwd at stop
// time. A turn that ended with the shell inside a subdirectory used to scatter
// condensed transcripts (and the delta cursor) into <repo>/<subdir>/.claude/tmp,
// splitting one session's state across paths. The walk stops below $HOME so a
// marker in the home directory can't hoist every project to the same place, and
// returns startDir unchanged when nothing is found, preserving the old behaviour.
function projectRoot(startDir) {
  const home = resolve(homedir());
  const start = resolve(startDir);
  const { root } = parsePath(start);
  let dir = start;
  let claudeDir = null;
  while (dir !== root && dir !== home) {
    // .git decides the root. .claude is a weaker signal - it may be a stray
    // directory an earlier run left in a subdirectory, which would otherwise keep
    // re-anchoring there - so it only wins when there is no .git above at all.
    if (existsSync(join(dir, '.git'))) return dir;
    if (!claudeDir && existsSync(join(dir, '.claude'))) claudeDir = dir;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return claudeDir ?? start;
}

const EDIT_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit']);
const READ_ONLY_SEGMENT = /^\s*(git diff|git log|git status|git show|ls|cat|grep|rg|find|head|tail|wc|sed -n|cd|pwd|echo|which|od|stat|file|diff|jq|sort|uniq|cut)\b/;
// A leading `VAR=value` run: `P=~/x; ls $P` is a read-only command whose first
// word is an assignment, not a verb. The trailing space is optional so that a
// segment which is nothing but an assignment reduces to empty.
const LEADING_ASSIGNMENTS = /^\s*(?:[A-Za-z_][A-Za-z0-9_]*=(?:'[^']*'|"[^"]*"|\S*)\s*)*/;
const SEGMENT_SEPARATORS = /;|&&|\|\||\|/;
// `find` is read-only until it is handed something to run.
const FIND_ACTIONS = /\B-(exec|execdir|delete|ok|okdir)\b/;

// Read-only only when EVERY segment is, and none redirects. Shell this cannot
// parse (loops, conditionals, substitution) has no read-only verb in the first
// position and so falls through as mutating, which is the safe direction.
function isReadOnlyBash(command) {
  const cmd = String(command ?? '');
  if (!cmd.trim()) return false;
  if (/>/.test(cmd) || FIND_ACTIONS.test(cmd)) return false;
  return cmd.split(SEGMENT_SEPARATORS).every(seg => {
    // A segment that is nothing but assignments (`P=/tmp`) sets a variable and
    // touches no file.
    const verb = seg.replace(LEADING_ASSIGNMENTS, '');
    return !verb.trim() || READ_ONLY_SEGMENT.test(verb);
  });
}

function parseLines(lines) {
  const out = [];
  for (const line of lines) {
    if (!line || line[0] !== '{') continue;
    try { out.push(JSON.parse(line)); } catch { /* skip malformed lines */ }
  }
  return out;
}

// The analyzer runs on another model and receives its own attribution reminder,
// while the session's sits near the transcript head and is usually truncated
// away. Scan the full transcript from the end for the session's latest values.
function sessionAttribution(lines) {
  let model = null, trailer = null, apiModel = null;
  for (let i = lines.length - 1; i >= 0 && !(model && trailer); i--) {
    const line = lines[i];
    const wanted = (!model && line.includes('"type":"model"'))
      || (!trailer && line.includes('"commit":'))
      || (!apiModel && line.includes('"type":"assistant"'));
    if (!wanted) continue;
    let obj;
    try { obj = JSON.parse(line); } catch { continue; }
    const att = obj.type === 'attachment' ? obj.attachment : null;
    if (!model && att?.type === 'model' && att.identity?.marketingName) model = att.identity.marketingName;
    if (!trailer && typeof att?.commit === 'string') {
      trailer = att.commit.split('\n').map(l => l.trim()).filter(Boolean).join('; ') || null;
    }
    const m = obj.type === 'assistant' ? obj.message?.model : null;
    if (!apiModel && m && m !== '<synthetic>') apiModel = m;
  }
  const parts = [];
  if (model || apiModel) parts.push(`model ${model ?? apiModel}`);
  if (trailer) parts.push(`commit trailer lines: ${trailer}`);
  return parts.length ? `Session attribution: ${parts.join(', ')}` : null;
}

// Top-level user message: string content, or a text block with no tool_result.
function isUserMessage(obj) {
  if (obj.type !== 'user') return false;
  const c = obj.message?.content;
  if (typeof c === 'string') return c.trim().length > 0;
  if (!Array.isArray(c)) return false;
  return c.some(b => b.type === 'text') && !c.some(b => b.type === 'tool_result');
}

function deltaStats(entries, rootDir) {
  let toolUses = 0, userMessages = 0, edits = 0, mutatingBash = 0;
  const files = new Set();
  const external = new Set();
  // A path outside the project root (a plan under ~/.claude, a scratchpad file)
  // can never show up in the slice diff, so it is kept apart from the list the
  // analyzer is told to diff rather than dropped or silently mixed in.
  const addFile = (f) => {
    if (typeof f !== 'string' || !f) return;
    const p = f.replace(/\n/g, '');
    if (!rootDir || !p.startsWith('/')) { files.add(p); return; }
    const rel = relative(rootDir, p);
    if (rel && !rel.startsWith('..')) files.add(rel);
    else external.add(p);
  };
  for (const obj of entries) {
    if (isUserMessage(obj)) userMessages++;
    if (obj.type === 'attachment' && obj.attachment?.type === 'edited_text_file') addFile(obj.attachment.filename);
    if (obj.type !== 'assistant' || !Array.isArray(obj.message?.content)) continue;
    for (const block of obj.message.content) {
      if (block.type !== 'tool_use') continue;
      toolUses++;
      if (EDIT_TOOLS.has(block.name)) {
        edits++;
        addFile(block.input?.file_path ?? block.input?.notebook_path);
      } else if (block.name === 'Bash' && !isReadOnlyBash(block.input?.command)) {
        mutatingBash++;
      }
    }
  }
  return { toolUses, userMessages, edits, mutatingBash, files: [...files], external: [...external] };
}

const ANALYSIS_HEADER = '### Goals';

// Newest file that actually looks like an analysis - see the header check in
// persist-analysis.mjs for what else lands in this directory.
function latestAnalysis(sessionId) {
  try {
    const names = readdirSync(ANALYSES_DIR).filter(f => f.startsWith(`${sessionId}-`) && f.endsWith('.md')).sort();
    for (let i = names.length - 1; i >= 0; i--) {
      const full = join(ANALYSES_DIR, names[i]);
      try {
        if (readFileSync(full, 'utf8').startsWith(ANALYSIS_HEADER)) return full;
      } catch { /* unreadable, try the one before it */ }
    }
    return null;
  } catch { return null; }
}

const RULES_HEAD_BYTES = 8192;
const RULES_TOTAL_BYTES = 16384;
const RULES_MAX_DEPTH = 3;

// Cut a Buffer at max bytes without splitting a UTF-8 sequence: back off past
// any continuation byte (10xxxxxx) that would be left orphaned by the cut.
function utf8Head(buf, max) {
  if (buf.length <= max) return buf;
  let end = max;
  while (end > 0 && (buf[end] & 0xc0) === 0x80) end--;
  return buf.subarray(0, end);
}

// Project-first, then global. A file over RULES_HEAD_BYTES is passed as a
// truncated head copy rather than dropped - dropping it meant the projects with
// the most project-specific rules were the ones never checked against them. The
// head, not the original size, is what counts toward the total cap.
function instructionFiles(rootDir, outDir, sessionId) {
  const candidates = [];
  // Rule directories get organised into subdirectories (personal/, common/), and
  // a flat read found nothing at all for exactly the people with the most rules.
  const rulesIn = (dir, depth = RULES_MAX_DEPTH) => {
    let entries;
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return []; }
    const out = [];
    for (const e of [...entries].sort((a, b) => a.name.localeCompare(b.name))) {
      const full = join(dir, e.name);
      if (e.isFile() && e.name.endsWith('.md')) out.push(full);
      else if (e.isDirectory() && depth > 1) out.push(...rulesIn(full, depth - 1));
    }
    return out;
  };
  if (rootDir) {
    candidates.push(join(rootDir, 'CLAUDE.md'), ...rulesIn(join(rootDir, '.claude/rules')));
  }
  const home = homedir();
  candidates.push(join(home, '.claude/CLAUDE.md'), ...rulesIn(join(home, '.claude/rules')));
  const out = [];
  const capped = [];
  let total = 0;
  let copies = 0;
  for (const f of candidates) {
    let size;
    try { size = statSync(f).size; } catch { continue; }
    const take = Math.min(size, RULES_HEAD_BYTES);
    if (total + take > RULES_TOTAL_BYTES) { capped.push(`${f} (${size}B)`); continue; }
    if (size > RULES_HEAD_BYTES) {
      const base = parsePath(f).base.replace(/[^A-Za-z0-9._-]/g, '_');
      const copy = join(outDir, `rules-${sessionId}-${++copies}-${base}`);
      try {
        const head = utf8Head(readFileSync(f), RULES_HEAD_BYTES);
        writeFileSync(copy, `[TRUNCATED HEAD of ${f} - first ${head.length} of ${size} bytes]\n\n${head.toString('utf8')}\n`);
        log(`RULES: truncated ${f} (${size}B -> ${head.length}B head) -> ${copy}`);
      } catch {
        log(`RULES: skipped ${f} (${size}B, could not write a truncated head)`);
        continue;
      }
      total += take;
      out.push(copy);
      continue;
    }
    total += take;
    out.push(f);
  }
  if (capped.length) log(`RULES: total cap skipped ${capped.length} file(s): ${capped.join(', ')}`);
  return out;
}

// A prompt the user typed. Task notifications, subagent hand-backs, compact
// summaries and command output are user entries too. Newer transcripts mark
// typed prompts with origin.kind 'human'; older ones carry no origin.
function isPrompt(obj) {
  if (!isUserMessage(obj) || obj.isMeta || obj.isCompactSummary) return false;
  if (obj.origin) return obj.origin.kind === 'human';
  const c = obj.message.content;
  const text = typeof c === 'string' ? c : c.find(b => b.type === 'text')?.text ?? '';
  return !/^\s*<(local-command-|task-notification)/.test(text);
}

// The entries since the last typed prompt, and that prompt's uuid. Scans from
// the end and parses only candidate lines, since this runs on every Stop while
// the self-check is on.
function currentTurn(lines) {
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!lines[i].includes('"type":"user"')) continue;
    let obj;
    try { obj = JSON.parse(lines[i]); } catch { continue; }
    if (isPrompt(obj)) return { uuid: obj.uuid ?? null, entries: parseLines(lines.slice(i)) };
  }
  return null;
}

// Entries of the subagents this turn dispatched, nested ones included. They are
// in <transcript>/subagents/agent-<id>.jsonl; the main session answers for them.
function subagentEntries(transcriptPath, entries) {
  const dir = join(transcriptPath.replace(/\.jsonl$/, ''), 'subagents');
  const seen = new Set();
  const out = [];
  const queue = [entries];
  while (queue.length) {
    for (const obj of queue.pop()) {
      const id = obj.toolUseResult?.agentId;
      if (typeof id !== 'string' || !/^[\w-]+$/.test(id) || seen.has(id)) continue;
      seen.add(id);
      let sub;
      try { sub = parseLines(readFileSync(join(dir, `agent-${id}.jsonl`), 'utf8').split('\n')); } catch { continue; }
      out.push(...sub);
      queue.push(sub);
    }
  }
  return out;
}

const SELF_CHECK_PROMPT = `Before you hand this turn back, take an honest look at the work itself. If this were going out the door now, would you ship it as it is, or is there something you would want to fix first?

Judge the whole turn, including anything your subagents changed, as a careful engineer would judge their own change before merging. Does it do what the user asked? Does it work? Is there a problem with the approach that you can already see will cause trouble later?

Set the bar high. A fix is worth making only if leaving it would matter: a gap in what was asked, a bug, a design choice you already regret. Style, naming, polish, and ideas for later are not reasons to hold the work back, and this is not the moment to grow the scope.

If you would ship it, reply with exactly "✓ Self-check: no major issues." and nothing more.

If you would not, say in one sentence what you would fix, then fix it. Where the fix needs the user's judgement, or an action others will see (a push, a publish, a delete), ask rather than act. If you ended the turn with a question for the user, leave it for them to answer.`;

// Whatever the hook returns is printed in full to the user, so the instruction
// goes to a file and the user sees one line. Inline it if the write fails.
// Name the tool and the absolute path: given a relative path, Claude once read it
// through Bash with a guessed fallback, and auto mode denied that for the session.
function writeBrief(file, instruction, label) {
  try {
    writeFileSync(file, instruction + '\n');
    log(`brief file: ${file}`);
    return `${label} Use the Read tool on '${resolve(file).replace(/\n/g, '')}' and follow it.`;
  } catch (err) {
    log(`BRIEF: write failed (${err.message}), sending the instruction inline`);
    return instruction;
  }
}

// 'off', 'module' (hand off, no brief), 'both' (hand off and brief), or
// 'fallback' (light mode is on but the analyzer has to take this review).
function lightDecision(sessionId, recovered) {
  if (LIGHT_MODE === 'off') return 'off';
  if (recovered) return 'fallback';
  const fresh = (file, maxMs) => {
    try { return Date.now() - statSync(file).mtimeMs <= maxMs; } catch { return false; }
  };
  if (!fresh(join(LIGHT_DIR, `alive-${sessionId}`), LIGHT_ALIVE_MAX_MS)) {
    log('LIGHT: no live module marker for this session, using the analyzer');
    return 'fallback';
  }
  return LIGHT_MODE === 'both' ? 'both' : 'module';
}

// The handoff advances the cursor before the module has reviewed anything. A
// request the module failed, or left unfinished past LIGHT_UNCONSUMED_MAX_MS,
// is a slice nobody reviewed: put the cursor back so the analyzer covers it.
// True when it did. Runs before the cursor is read.
function recoverLightSlice(sessionId, cursorFile) {
  if (LIGHT_MODE === 'off') return false;
  const prior = join(LIGHT_DIR, `light-${sessionId}.json`);
  let req, ageMs;
  try {
    ageMs = Date.now() - statSync(prior).mtimeMs;
    req = JSON.parse(readFileSync(prior, 'utf8'));
  } catch { return false; }
  // In 'both' the analyzer reviewed the slice whatever the module did.
  if (req.doneAt || req.handoff === 'both') return false;
  if (!req.failedAt && ageMs <= LIGHT_UNCONSUMED_MAX_MS) return false;
  try { unlinkSync(prior); } catch { /* recover again next Stop */ }
  const why = req.failedAt ? `failed (${String(req.failure ?? 'unknown').replace(/\s+/g, ' ').slice(0, 80)})`
    : req.consumedAt ? 'never finished' : 'was never picked up';
  if (!('prevCursor' in req)) {
    log(`LIGHT: previous review ${why}, using the analyzer`);
    return true;
  }
  try {
    if (typeof req.prevCursor === 'string' && req.prevCursor) {
      writeFileSync(cursorFile, req.prevCursor);
      // The cooldown reads this mtime, and the review it guards never ran. Just
      // past the cooldown, not zero: the sweep deletes cursors older than the TTL.
      const past = new Date(Date.now() - (COOLDOWN_SECONDS + 1) * 1000);
      utimesSync(cursorFile, past, past);
    } else {
      unlinkSync(cursorFile);
    }
  } catch { /* no cursor to put back: the analyzer reviews what it can */ }
  log(`LIGHT: previous review ${why}, the analyzer re-reviews its slice`);
  return true;
}

// Written to a temp name and renamed, so the module never reads half a file.
function writeLightRequest(sessionId, request) {
  try {
    mkdirSync(LIGHT_DIR, { recursive: true });
    chmodSync(LIGHT_DIR, 0o700);
    cleanupSessionsDir(LIGHT_DIR);
    const file = join(LIGHT_DIR, `light-${sessionId}.json`);
    writeFileSync(`${file}.tmp`, JSON.stringify(request) + '\n');
    renameSync(`${file}.tmp`, file);
    return true;
  } catch (err) {
    log(`LIGHT: request write failed (${err.message}), using the analyzer`);
    return false;
  }
}

function outputMode() {
  const useLegacyExit2 = cfg('CLAUDE_WATCHDOG_LEGACY_HOOK', 'CLAUDE_PLUGIN_OPTION_legacy_hook', 'false') === 'true';
  return useLegacyExit2 ? 'exit2' : supportsStopContext() ? 'context' : 'json';
}

function emit(visible, mode) {
  if (mode === 'exit2') {
    process.stderr.write(visible + '\n');
    process.exit(2);
  }
  const out = mode === 'context'
    ? { hookSpecificOutput: { hookEventName: 'Stop', additionalContext: visible } }
    : { decision: 'block', reason: visible };
  process.stdout.write(JSON.stringify(out));
  process.exit(0);
}

let markerDir = null;
let deltaFile = null;

process.on('exit', () => {
  if (markerDir) try { rmdirSync(markerDir); } catch { /* already removed or in use */ }
  if (deltaFile) try { unlinkSync(deltaFile); } catch { /* already removed */ }
});

try {
  mkdirSync(dirname(LOG_FILE), { recursive: true });
  for (const w of CONFIG_WARNINGS) log(w);
  mkdirSync(WATCHDOG_TMP, { recursive: true });
  chmodSync(WATCHDOG_TMP, 0o700);
  mkdirSync(GLOBAL_SESSIONS_DIR, { recursive: true });
  chmodSync(GLOBAL_SESSIONS_DIR, 0o700);
  mkdirSync(ANALYSES_DIR, { recursive: true });
  chmodSync(ANALYSES_DIR, 0o700);

  cleanupSessionsDir(GLOBAL_SESSIONS_DIR);
  capAnalyses();

  const disabled = cfg('CLAUDE_WATCHDOG_DISABLED', 'CLAUDE_PLUGIN_OPTION_DISABLED', '0');
  if (disabled === '1' || disabled === 'true') {
    log('SKIP: disabled via configuration');
    process.exit(0);
  }

  const orchestrator = skippingOrchestrator();
  if (orchestrator) {
    log(`SKIP: running under ${orchestrator} (disable_in_orchestrators)`);
    process.exit(0);
  }

  const input = readFileSync(0).slice(0, 65536).toString('utf8');
  dumpEvent('stop', input);
  const event = JSON.parse(input);

  const sessionId = event.session_id;
  const transcriptPath = event.transcript_path;
  const hookCwd = event.cwd;
  const stopReason = event.stop_reason ?? 'end_turn';

  if (!/^[a-zA-Z0-9_-]+$/.test(sessionId)) {
    log('SKIP: invalid session_id format');
    process.exit(0);
  }

  // One-shot self-owned sentinel. We drop this file whenever we block (trigger the
  // analyzer), and the very next Stop that carries stop_hook_active=true is treated
  // as our own analyzer echo and suppressed. It lives in GLOBAL_SESSIONS_DIR (created
  // early, before the local/global SESSIONS_DIR decision) so it resolves identically
  // on the block turn and the echo turn regardless of LOCAL_STORAGE.
  const ECHO_FILE = join(GLOBAL_SESSIONS_DIR, `echo-${sessionId}`);

  // Companion sentinel for the input-hold option. Written when we trigger the
  // analyzer; its presence tells the UserPromptSubmit hook (hold-input.mjs) to
  // block new prompts until the analysis lands. Lives in GLOBAL_SESSIONS_DIR for
  // the same reason as ECHO_FILE. NOTE: it must NOT be cleared on the echo-suppress
  // turn below — that Stop fires exactly when the analyzer got backgrounded and the
  // input box reopened, i.e. while the hold still needs to be active. It is cleared
  // by persist-analysis.mjs when the analyzer completes, on the stale-sentinel path
  // here, or by TTL in hold-input.mjs.
  const PENDING_FILE = join(GLOBAL_SESSIONS_DIR, `pending-${sessionId}`);

  if (event.agent_id) {
    log(`SKIP: running inside subagent/teammate (agent_id=${event.agent_id}, agent_type=${event.agent_type ?? 'unknown'})`);
    process.exit(0);
  }

  // Only the fields the gates read. A whole-event dump (chiefly
  // last_assistant_message) rotated the 1000-line log out inside two days;
  // CLAUDE_WATCHDOG_DUMP_EVENTS is the way to get full payloads.
  const bgCount = Array.isArray(event.background_tasks) ? event.background_tasks.length : 0;
  log(`--- session=${sessionId} stop_reason=${stopReason} ---`);
  log(`event: session=${sessionId} stop_reason=${stopReason} stop_hook_active=${event.stop_hook_active === true} background_tasks=${bgCount}`);
  rotateLog();

  if (stopReason !== 'end_turn') {
    log(`SKIP: stop_reason is '${stopReason}', not 'end_turn'`);
    process.exit(0);
  }

  // Suppress only the continuation that follows OUR OWN block, not every
  // continuation. Claude Code sets stop_hook_active=true on any Stop that is itself
  // the result of a Stop-hook block — including blocks from co-installed plugins
  // (e.g. a "run tests before stopping" hook). Keying purely on that flag (as #8
  // did) would make the watchdog silently never fire for users running such a
  // plugin. So we only skip when stop_hook_active is set AND our own echo sentinel
  // is present — proof the prior block was ours.
  const weBlockedLast = existsSync(ECHO_FILE);
  if (event.stop_hook_active === true && weBlockedLast) {
    try { unlinkSync(ECHO_FILE); } catch { /* already gone */ }
    log('SKIP: our own analyzer echo (stop_hook_active + echo sentinel)');
    process.exit(0);
  }
  if (weBlockedLast && event.stop_hook_active !== true) {
    // The continuation chain ended and the user did fresh work (this Stop is a real
    // end_turn, not a continuation). Clear the stale sentinel so it can't suppress a
    // genuine later echo, then proceed.
    try { unlinkSync(ECHO_FILE); } catch { /* already gone */ }
    try { unlinkSync(PENDING_FILE); } catch { /* already gone */ }
    log('ECHO: stale sentinel cleared (fresh turn, not a continuation)');
  }
  // stop_hook_active===true with NO sentinel => another plugin's continuation:
  // do NOT skip here; fall through to the cooldown / cursor / MIN_TOOL_USES gates,
  // which still prevent runaway re-triggering.

  // A non-empty background_tasks array means the session is paused with work
  // still in flight (a subagent, shell job, or workflow), not actually done.
  // Analyzing now would review a half-finished turn; the next clean Stop — once
  // the background work settles — analyzes the whole thing. These fields arrive
  // on the Stop input in Claude Code >= 2.1.145, so older versions (where the
  // array is absent) feature-detect to a no-op and behave exactly as before.
  const backgroundTasks = Array.isArray(event.background_tasks) ? event.background_tasks : [];
  if ((SKIP_WITH_BG === '1' || SKIP_WITH_BG === 'true') && backgroundTasks.length > 0) {
    const kinds = [...new Set(backgroundTasks.map(t => t.type))].join(',');
    log(`SKIP: ${backgroundTasks.length} background task(s) in flight (${kinds}); deferring to a clean stop`);
    process.exit(0);
  }

  // If a scheduled session cron is already set to run the analyzer (e.g. a user
  // has `/loop /analyze-session` running), don't double up — let the cron do it.
  // Gated behind the same opt-out as the background-task guard.
  if (SKIP_WITH_BG === '1' || SKIP_WITH_BG === 'true') {
    const crons = Array.isArray(event.session_crons) ? event.session_crons : [];
    if (crons.some(c => /analyze-session|session-analyzer/i.test(c.prompt || ''))) {
      log('SKIP: analysis already scheduled via session cron');
      process.exit(0);
    }
  }

  if (hookCwd && existsSync(join(hookCwd, '.claude-watchdog-skip'))) {
    log(`SKIP: disabled via .claude-watchdog-skip in ${hookCwd}`);
    process.exit(0);
  }

  // One root for the whole run: local storage, the touched-file split, the
  // commit range, and the instruction-file lookup must all agree on it.
  const projRoot = hookCwd && hookCwd !== 'null' && existsSync(hookCwd) ? projectRoot(hookCwd) : null;

  let SESSIONS_DIR = GLOBAL_SESSIONS_DIR;
  if (LOCAL_STORAGE === '1' || LOCAL_STORAGE === 'true') {
    if (projRoot) {
      const rootDir = projRoot;
      if (rootDir !== resolve(hookCwd)) log(`LOCAL_STORAGE: anchored to project root ${rootDir} (cwd was ${hookCwd})`);
      const localDir = join(rootDir, '.claude/tmp/claude-watchdog/sessions');
      try {
        mkdirSync(localDir, { recursive: true });
        chmodSync(localDir, 0o700);
        cleanupSessionsDir(localDir);
        SESSIONS_DIR = localDir;
        log(`LOCAL_STORAGE: using project-local path ${SESSIONS_DIR}`);
      } catch {
        log('LOCAL_STORAGE: cannot create local dir, falling back to global');
      }
    } else {
      log('LOCAL_STORAGE: hook_cwd empty or invalid, falling back to global');
    }
  }

  // At most one self-check per user prompt. A Stop-hook continuation is never
  // checked, and the sentinel holds the checked prompt's uuid, because a finished
  // background task re-fires Stop for the same prompt. When the self-check skips,
  // the analyzer gates below run as usual.
  if ((SELF_CHECK === '1' || SELF_CHECK === 'true') && event.stop_hook_active !== true
      && transcriptPath && existsSync(transcriptPath)) {
    const SELF_CHECK_FILE = join(GLOBAL_SESSIONS_DIR, `selfcheck-${sessionId}`);
    const turn = currentTurn(readFileSync(transcriptPath, 'utf8').split('\n'));
    let checked = '';
    try { checked = readFileSync(SELF_CHECK_FILE, 'utf8').trim(); } catch { /* none yet */ }
    const turnStats = turn ? deltaStats([...turn.entries, ...subagentEntries(transcriptPath, turn.entries)], null) : null;
    if (!turn || !turn.uuid) {
      log('SELF_CHECK: skipped, no user message in the transcript');
    } else if (checked === turn.uuid) {
      log('SELF_CHECK: skipped, this prompt was already checked');
    } else if (turnStats.edits === 0 && turnStats.mutatingBash === 0) {
      log('SELF_CHECK: skipped, read-only turn');
    } else {
      const mode = outputMode();
      log(`SELF_CHECK: triggering (edits=${turnStats.edits} mutating_bash=${turnStats.mutatingBash} mode=${mode})`);
      try { writeFileSync(SELF_CHECK_FILE, turn.uuid + '\n'); } catch { /* best-effort; stop_hook_active still prevents a loop */ }
      const visible = writeBrief(join(SESSIONS_DIR, `brief-selfcheck-${sessionId}.md`), SELF_CHECK_PROMPT, 'Watchdog self-check…');
      emit(visible, mode);
    }
  }

  // The cursor and the lock are per session, not per project root. A session that
  // moves into a git worktree gets a new root (the worktree's own .git file), and
  // keeping them under that root lost the cursor and re-analysed the whole session.
  const MARKER = join(GLOBAL_SESSIONS_DIR, sessionId);
  const CURSOR_FILE = join(GLOBAL_SESSIONS_DIR, `cursor-${sessionId}.txt`);
  const DELTA_FILE = join(SESSIONS_DIR, `delta-${sessionId}.tmp`);

  try {
    mkdirSync(MARKER);
  } catch (err) {
    if (err.code === 'EEXIST') {
      log(`SKIP: concurrent run already in progress for ${sessionId}`);
      process.exit(0);
    }
    throw err;
  }
  markerDir = MARKER;
  deltaFile = DELTA_FILE;

  // Adopt a cursor written by a version that kept it in project-local storage.
  // The cooldown reads the cursor's mtime, so the copy keeps it.
  const legacyCursor = join(SESSIONS_DIR, `cursor-${sessionId}.txt`);
  if (legacyCursor !== CURSOR_FILE && !existsSync(CURSOR_FILE) && existsSync(legacyCursor)) {
    try {
      const { atime, mtime } = statSync(legacyCursor);
      writeFileSync(CURSOR_FILE, readFileSync(legacyCursor));
      utimesSync(CURSOR_FILE, atime, mtime);
      unlinkSync(legacyCursor);
      log(`CURSOR: adopted project-local cursor ${legacyCursor}`);
    } catch { /* unreadable: start a fresh slice */ }
  }

  if (!transcriptPath || !existsSync(transcriptPath)) {
    log(`SKIP: transcript not found at '${transcriptPath}'`);
    process.exit(0);
  }

  let cursorUuid = '';
  let cursorLinenum = 0;
  let deltaStart = 1;
  // HEAD as of the previous analysis: the base of this slice's commit range.
  // Absent from cursors written before line 4 existed.
  let baseSha = '';

  const lightRecovered = recoverLightSlice(sessionId, CURSOR_FILE);
  // Handed to the light module so a failed review can be undone.
  let prevCursorRaw = null;

  if (existsSync(CURSOR_FILE)) {
    prevCursorRaw = readFileSync(CURSOR_FILE, 'utf8');
    const cursorLines = prevCursorRaw.split('\n');
    const rawUuid = cursorLines[0] || '';
    const rawLinenum = cursorLines[1] || '';
    const cursorTranscript = cursorLines[2] || '';
    const rawSha = cursorLines[3] || '';

    if (SHA_RE.test(rawSha)) baseSha = rawSha;
    else if (rawSha) log('CURSOR: malformed base sha, no commit range');

    if (/^[A-Za-z0-9_-]+$/.test(rawUuid)) {
      cursorUuid = rawUuid;
    } else {
      log('CURSOR: malformed uuid, ignoring cursor');
    }

    if (/^[0-9]+$/.test(rawLinenum)) {
      cursorLinenum = parseInt(rawLinenum, 10);
    }

    if (cursorTranscript && !existsSync(cursorTranscript)) {
      log('CURSOR: stale transcript path, ignoring cursor');
      cursorUuid = '';
      cursorLinenum = 0;
      // The slice reverts to the whole transcript, so the recorded sha no longer
      // bounds it.
      baseSha = '';
    }
  }

  if (COOLDOWN_SECONDS > 0 && existsSync(CURSOR_FILE)) {
    const age = (Date.now() - statSync(CURSOR_FILE).mtimeMs) / 1000;
    if (age < COOLDOWN_SECONDS) {
      log(`SKIP: cooldown active (${Math.floor(age)}s < ${COOLDOWN_SECONDS}s since last trigger)`);
      process.exit(0);
    }
  }

  if (cursorUuid) {
    const result = slice(transcriptPath, cursorUuid, String(cursorLinenum));
    deltaStart = result.deltaStart;
    log(`CURSOR: uuid=${cursorUuid} hint=${cursorLinenum} -> delta starts at line ${deltaStart}`);
  }

  const allLines = readFileSync(transcriptPath, 'utf8').split('\n');
  const deltaLines = allLines.slice(deltaStart - 1);
  writeFileSync(DELTA_FILE, deltaLines.join('\n'));

  const stats = deltaStats(parseLines(deltaLines), projRoot ?? hookCwd ?? null);
  const toolUseCount = stats.toolUses;
  log(`tool_use count (delta): ${toolUseCount} (edits=${stats.edits} mutating_bash=${stats.mutatingBash} user_messages=${stats.userMessages})`);
  if (toolUseCount < MIN_TOOL_USES) {
    log(`SKIP: delta too small (${toolUseCount} < ${MIN_TOOL_USES}), cursor unchanged`);
    process.exit(0);
  }
  if (stats.edits === 0 && stats.mutatingBash === 0) {
    log('SKIP: delta has no file edits or mutating shell commands (read-only turn), cursor unchanged');
    process.exit(0);
  }
  if (stats.userMessages === 0) {
    log('SKIP: delta has no top-level user messages, cursor unchanged');
    process.exit(0);
  }

  const RAW_FILE = join(SESSIONS_DIR, `raw-${sessionId}.txt`);
  const CONDENSED_FILE = join(SESSIONS_DIR, `condensed-${sessionId}.txt`);

  const rawContent = extractTranscript(deltaLines);
  const verbose = cfg('CLAUDE_WATCHDOG_VERBOSE', 'CLAUDE_PLUGIN_OPTION_VERBOSE', '0');
  const isVerbose = verbose === '1' || verbose === 'true';

  // condense() prepends its own [TRUNCATED] notice when it trims, unconditionally.
  const { content, rawSize } = condense(rawContent, CONDENSED_MAX_BYTES);
  let condensedContent = content;

  // The delta ends on tool results, so the concluding turn - the deliverable the
  // analyzer must judge - is absent. Appended after condense() so it is never
  // truncated away.
  const finalMsg = (event.last_assistant_message ?? '').trim();
  // The flush is a race, not a guarantee: on a slower turn the message is already
  // on disk and in the delta, and appending unconditionally would duplicate it.
  // Probe on the tail so a message split across several text blocks still matches
  // its own last ASSISTANT line.
  const alreadyPresent = finalMsg && condensedContent.includes(finalMsg.slice(-200));
  if (finalMsg && !alreadyPresent) {
    condensedContent += `\n\n=== FINAL ASSISTANT MESSAGE (session ended here) ===\n${finalMsg}\n`;
  }

  if (isVerbose) {
    const { user, midTurn } = counts(condensedContent);
    const condensedSize = Buffer.byteLength(condensedContent, 'utf8');
    condensedContent = `[DIAGNOSTICS] raw=${rawSize}B condensed=${condensedSize}B tool_uses=${toolUseCount} user_messages=${user} mid_turn_messages=${midTurn} delta_start=${deltaStart}\n\n${condensedContent}`;
  }

  if (!condensedContent || condensedContent.trim().length === 0) {
    log('SKIP: condensed transcript is empty');
    process.exit(0);
  }

  writeFileSync(CONDENSED_FILE, condensedContent);
  const condensedSize = Buffer.byteLength(condensedContent, 'utf8');
  log(`condensed file: ${CONDENSED_FILE} (${condensedSize} bytes)`);

  const mode = outputMode();
  let light = lightDecision(sessionId, lightRecovered);
  log(light === 'module'
    ? 'TRIGGER: handing the review to the light-mode module'
    : `TRIGGER: injecting session-analyzer subagent request (mode=${mode})`);

  const safeCwd = (hookCwd || '').replace(/\n/g, '');
  const safeCondensed = CONDENSED_FILE.replace(/\n/g, '');

  const isInteractive = INTERACTIVE_RECS === '1' || INTERACTIVE_RECS === 'true';
  const safeTodoPath = join(safeCwd, '.claude/watchdog-todo.md').replace(/\n/g, '');

  // Backgrounding the analyzer produced a relay that compressed the review to a
  // third of its length, and twice skipped presenting it and acted on a finding
  // instead. Both branches carry the same foreground/verbatim rule. A clean
  // analysis is already persisted, so relaying it in full only adds noise. The
  // agent can still end up backgrounded; its finish notice must then present the
  // analysis, not drop it.
  const foreground = `Run the agent in the FOREGROUND and wait for it to return before you reply. Do not background it and do not answer with a promise to report back later.

If the analysis has no Efficiency, Quality, or Compliance section and its Recommendations section is "none", it is clean: reply with exactly "✓ Watchdog check successful - nothing to report." and nothing else. Otherwise, present the analysis verbatim and in full - do not summarise, shorten, reorder, or reformat it.

If a notice that the analyzer finished arrives after you have already presented the analysis or the clean line, do not repeat or comment on it: reply with exactly "✓ Watchdog check already reported.". If you have not presented it yet, apply the rule above to the analysis in the notice now.`;

  // Rule files apply to every later session, so the fix branch drafts
  // [instruction] items instead of writing them.
  const isFix = FIX_RECS === '1' || FIX_RECS === 'true';
  const fixRules = `- [code]: make the change. Check the finding against the code first; if it is wrong or already addressed, skip it.
- [instruction]: show the rule text you would add and where, but do not write it to CLAUDE.md or any rules file unless the user asks.
- [process]: nothing to change; leave it as presented.
Do not commit or push the fixes. Finish with one line per recommendation: applied, skipped (and why), or left for the user.`;

  const askBlock = `If the analysis has recommendations, extract them from the Recommendations section. Each is tagged [code], [instruction], or [process]. Use the AskUserQuestion tool to present them as actionable options:
- question: "Which recommendations would you like to address?"
- header: "Actions"
- multiSelect: true
- For each recommendation, create an option with the bold title as the label and a description that starts with its tag (e.g. "[code] ...")`;

  let postAnalysis;
  if (isInteractive && isFix) {
    postAnalysis = `${foreground}

${askBlock}

If the user selects any recommendations, apply them now, after the analysis has been presented in full:
${fixRules}

Do not act on any recommendation the user does not select. Then stop.`;
  } else if (isInteractive) {
    postAnalysis = `${foreground}

${askBlock}

If the user selects any recommendations, save them as a markdown checklist to '${safeTodoPath}' (create the directory if needed). Put selected [instruction] items under a "## Rules to add" heading and all other selected items under a "## Tasks" heading; omit an empty heading. Format each item as an unchecked task: "- [ ] recommendation text". If the file already exists, overwrite it.

Do not act on any recommendation the user does not select. Then stop.`;
  } else if (isFix) {
    postAnalysis = `${foreground}

If the analysis has recommendations, apply them in this turn, after the analysis has been presented in full:
${fixRules}

Then stop.`;
  } else {
    postAnalysis = `${foreground}

Do not act on any recommendation unless the user asks. Then stop.`;
  }

  const hadCursor = Boolean(cursorUuid);
  const prevAnalysis = latestAnalysis(sessionId);
  const rulesOn = INCLUDE_RULES === '1' || INCLUDE_RULES === 'true';
  const rules = rulesOn ? instructionFiles(projRoot, SESSIONS_DIR, sessionId) : [];

  // A rebase, amend, or reclone can orphan the recorded base; a range the
  // analyzer cannot resolve is worse than no range.
  let commitRange = '';
  if (baseSha && projRoot) {
    if (gitHasCommit(projRoot, baseSha)) commitRange = baseSha;
    else log(`GIT: recorded base ${baseSha} is not in this repository, no commit range`);
  }

  const promptLines = [
    `Read and analyze the condensed session transcript at '${safeCondensed}'. The working directory is '${safeCwd}'.`,
    hadCursor
      ? 'This is a continuation: the transcript covers only work since the previous analysis.'
      : 'This is the first analysis for this session.',
  ];
  if (commitRange) {
    promptLines.push(`Commit range for this slice: git diff ${commitRange}..HEAD, plus git status and git diff for uncommitted work. That range is the slice boundary whether or not the work was committed.`);
  }
  // Most auto-mode edits go through Bash, so an empty editor-tool list is not
  // evidence that nothing changed. When the only edits were out of root, saying
  // none were detected contradicts the line that lists them immediately below.
  const emptyTouched = stats.external.length
    ? 'no edits inside the project root; this slice\'s editor-tool edits were all outside it (see next line)'
    : 'no editor-tool edits detected; check commits and git status';
  promptLines.push(`Files touched this slice: ${stats.files.length ? stats.files.join(', ') : emptyTouched}`);
  if (stats.external.length) {
    promptLines.push(`Files touched outside the project root (not part of the slice diff): ${stats.external.join(', ')}`);
  }
  const attribution = sessionAttribution(allLines);
  if (attribution) promptLines.push(attribution.replace(/\n/g, ''));
  if (prevAnalysis) promptLines.push(`Previous analysis (optional context, read only if useful): ${prevAnalysis.replace(/\n/g, '')}`);
  if (rules.length) promptLines.push(`User instruction files (read only when a compliance question actually arises): ${rules.join(', ')}`);
  promptLines.push('Provide your critical analysis.');
  const safePrompt = promptLines.join('\n').replace(/"/g, "'");

  const instruction = `Please spawn a session-analyzer agent to critically analyze this session.

Use the Agent tool with:
- subagent_type: "claude-watchdog:session-analyzer"
- model: "sonnet"
- prompt: "${safePrompt}"

${postAnalysis}`;

  if (light === 'module' || light === 'both') {
    const handed = writeLightRequest(sessionId, {
      version: 1,
      sessionId,
      projectRoot: projRoot,
      cwd: safeCwd,
      commitRange: commitRange || null,
      touchedFiles: stats.files,
      externalFiles: stats.external,
      attribution: attribution || null,
      isContinuation: hadCursor,
      analysesDir: ANALYSES_DIR,
      prevCursor: prevCursorRaw,
      handoff: light,
      createdAt: new Date().toISOString(),
    });
    if (!handed) light = 'fallback';
  }

  const visible = light === 'module'
    ? ''
    : writeBrief(join(SESSIONS_DIR, `brief-${sessionId}.md`), instruction, 'Watchdog is running checks…');

  const cursorResult = lastUuid(DELTA_FILE);
  if (cursorResult) {
    if (/^[A-Za-z0-9_-]+$/.test(cursorResult.uuid)) {
      const absLine = (deltaStart - 1) + cursorResult.relLine;
      // Line 4 is HEAD now, which the next run uses as its slice base. Empty
      // when the cwd is not a repository; the line is written either way so the
      // file is always four lines wide.
      const headSha = projRoot ? gitHead(projRoot) : null;
      writeFileSync(CURSOR_FILE, `${cursorResult.uuid}\n${absLine}\n${transcriptPath}\n${headSha ?? ''}\n`);
      log(`CURSOR: updated to uuid=${cursorResult.uuid} line=${absLine} head=${headSha ?? 'none'}`);
    } else {
      log('CURSOR: invalid last-uuid output, cursor unchanged');
    }
  }

  if (light === 'module') {
    log('LIGHT: handed to the module');
    process.exit(0);
  }
  if (light === 'both') log('LIGHT: handed to the module, analyzer runs too');

  // Drop the self-owned sentinel just before we block, so the analyzer's resulting
  // Stop (which carries stop_hook_active=true) is recognized as our own echo and
  // suppressed exactly once. Covers every output mode.
  try { writeFileSync(ECHO_FILE, new Date().toISOString() + '\n'); } catch { /* sentinel best-effort; cooldown+cursor+MIN_TOOL_USES still gate the echo */ }

  if (HOLD_INPUT === '1' || HOLD_INPUT === 'true') {
    try { writeFileSync(PENDING_FILE, new Date().toISOString() + '\n'); } catch { /* best-effort; without it the hold simply never engages */ }
  }

  emit(visible, mode);
} catch (err) {
  try { log(`ERROR: unexpected failure: ${err.message}`); } catch { /* logging itself failed */ }
  process.exit(0);
}
