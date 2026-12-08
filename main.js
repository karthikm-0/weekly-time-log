'use strict';

const {
  Plugin, ItemView, Modal, AbstractInputSuggest, Component, MarkdownRenderChild, Notice, PluginSettingTab, Setting, moment,
  normalizePath, prepareFuzzySearch, getAllTags, TFile, Platform, Menu, setIcon,
} = require('obsidian');

const VIEW_TYPE = 'weekly-time-log-view';
const TRACKER_VIEW = 'weekly-time-log-tracker';
const UPCOMING_VIEW = 'weekly-time-log-upcoming';
const FC_ID = 'full-calendar-remastered';
const FC_VIEWS = ['full-calendar-view', 'full-calendar-sidebar-view'];
const FC_EXTRA = 'wtl-tasks'; // the event source of tasks Full Calendar leaves out
const TASKS_ID = 'obsidian-tasks-plugin';
const MEETING_LOG_ID = 'meeting-log';

// Storage is split so a plugin reinstall/upgrade never loses your labels:
//  - vault file (dataFile): labels and preferences; syncs and backs up with the vault
//  - plugin data.json: only what belongs to this install
const DEFAULT_DATA_FILE = 'Time Logs/time-log-data.json';
const LOCAL_KEYS = ['token', 'lastCheck', 'dataFile', 'upcomingOpened', 'lastPlanNag'];

const DEFAULTS = {
  token: null,           // Full Calendar API token
  // calendar id -> true/false, only for calendars you switched. Anything not listed
  // follows the default (on, except the Tasks calendar), so new calendars show up.
  calendarChoices: {},
  weekStart: 'calendar', // 'calendar' | '0' (Sun) | '1' (Mon)
  exportFolder: 'Time Logs',
  // One grouping per line, e.g. "Role: postdoc (uist2026, chi2026), faculty"
  tagGroups: '',
  // Broad life areas, predicted for every block (not tags). One per line:
  // "Area: hint words, #tags". Order sets the chart colours.
  areas: [
    'Work: meeting, sync, writing, email, review, lecture, grading, research',
    'Meals: lunch, dinner, breakfast, brunch, coffee, eat',
    'Exercise: gym, run, workout, yoga, walk, swim, climb, bike',
    'Personal: errands, groceries, doctor, appointment, family, chores',
    'Social: drinks, party, friends, hangout',
    'Rest: nap, break, rest',
  ].join('\n'),
  defaultTaskArea: 'Work', // area for blocks attached to a task when nothing else says otherwise
  areaLabels: {},          // blockKey -> { area, title, tags }: confirmed areas, also training data
  // Activities and their areas, one per line: "Activity: Area". Used by the Tracker panel and to
  // sort aTimeLogger types into areas (types not listed stay Unsorted).
  activities: ['Eating: Meals', 'Hygiene: Personal', 'Exercise: Exercise', 'Non-work: Personal'].join('\n'),
  tracked: [],             // { id, activity, start (ms), end (ms | null while running) }
  // aTimeLogger CSV exports dropped here are read into the log (vault folder, or a full
  // path on the Mac such as an iCloud Drive folder). The files stay the source of truth.
  importFolder: 'Time Logs/aTimeLogger',
  view: null,            // last grouping picked in the full log
  minScore: 0.55,
  autoExport: true,      // save last week's CSV daily, and re-save after reviewing
  remind: true,          // nudge while last week has unreviewed blocks
  useTagColors: true,    // reuse colours tags already have (Colored Tags, snippets)
  lastCheck: null,       // ISO date of the last background check
  dataFile: DEFAULT_DATA_FILE,
  // Coming up panel
  upcomingWeeks: 6,      // weeks ahead in its grid
  upcomingLookback: 8,   // weeks back that logged time counts towards a task
  upcomingSkipTags: '#papers_unread', // tasks with these tags are left out
  upcomingOpened: false, // opened in the sidebar once on first run; after that, where you left it
  fcAllTasks: true,      // put the tasks Full Calendar leaves out (only ⏳, or only 📅) on its calendars too
  fcTaskColor: '',       // their colour; '' uses Full Calendar's Tasks calendar colour
  // Planning
  blockHours: 1,           // length of a block made by dropping a task on the calendar
  planCalendar: null,      // Full Calendar calendar id those blocks go on (default: one called "Planned")
  planRule: 'dated',       // what needs a plan: 'dated' (anything in the next 2 weeks) | 'due' (📅 deadlines)
  noPlanNeeded: {},        // task key -> day you said it doesn't need time booked
  estimates: {},           // task key -> hours you think it needs in all
  targets: {},             // grouping id -> { value: { weekly, hours, by } }: hours a week, and/or in all, for a project
  actuals: {},             // task key -> { desc, tags, hours, done }: what finished tasks took (for suggestions)
  notFor: {},              // blockKey -> task keys you said the block isn't for (never guessed again)
  lastPlanNag: null,       // ISO date of the last "needs a plan" notice
  // blockKey -> { kind: 'task'|'tag'|'mix'|'none', task, taskDesc, taskPath, tasks, extraTags, tags, title, date }
  // Every confirmed label; also the training data for future suggestions.
  annotations: {},
};

const TAG_ONLY_MIN = 0.6;   // tag confidence needed to suggest "tag only"
const NONE_MIN = 0.6;       // share of similar past blocks marked "not task work"
const HISTORY_SIM_MIN = 0.6; // title similarity for a past label to count

// ---------------------------------------------------------------------------
// Tasks parsing

const TASK_LINE = /^\s*(?:[-*+]|\d+[.)])\s+\[(.)\]\s+(.*)$/;
const SIGNIFIER = /[⏳📅🛫✅➕❌🔁🆔⛔🏁🔺⏫🔼🔽⏬]/u;
const TAG = /(^|\s)#([\p{L}\p{N}_/-]+)/gu;
const NO_PLAN_TAG = 'noplan'; // #noplan on a task: no plan needed. Never a category.
// #est_3h, #est_90m, #est_1h30 on a task: its estimate. (#est_1.5h isn't a whole tag to Obsidian, but reads fine here.)
const EST_TAG = /(^|\s)#est[_/-](\d[\dhm.]*)(?=\s|$)/gi;
/** Tags that say something about planning a task, not what it's about. */
const isPlanTag = t => t.toLowerCase() === NO_PLAN_TAG || /^est[_/-]\d/i.test(t);
const DAY_PLANNER_TIME = /^(\d{1,2}:\d{2})\s*(?:-\s*(\d{1,2}:\d{2})\s*)?/;
// Full Calendar's other way of writing a time on a task: "Task (10:00-11:30)".
const TASK_TIME = /\s*\((\d{1,2}:\d{2}(?:\s*[AaPp][Mm])?)(?:-(\d{1,2}:\d{2}(?:\s*[AaPp][Mm])?))?\)/;

function dateAfter(text, emoji) {
  const m = text.match(new RegExp(emoji + '\\uFE0F?\\s*(\\d{4}-\\d{2}-\\d{2})', 'u'));
  return m ? m[1] : null;
}

function findTags(text) {
  const out = [];
  for (const t of (text || '').matchAll(TAG)) out.push(t[2]);
  return out;
}

// Tasks priorities, highest first; no emoji is "normal" (3), sorted as Tasks does.
const PRIORITIES = ['🔺', '⏫', '🔼', null, '🔽', '⏬'];

function priorityOf(body) {
  const i = PRIORITIES.findIndex(p => p && body.includes(p));
  return i < 0 ? 3 : i;
}

/** The time Full Calendar put on a task (by dragging it into a slot): { start, end } as "HH:mm", end may be null. */
function taskTime(body) {
  const m = body.match(DAY_PLANNER_TIME) || body.match(TASK_TIME);
  if (!m) return null;
  const hm = x => (x ? moment(x.trim(), ['H:mm', 'h:mm a', 'h:mma']).format('HH:mm') : null);
  return { start: hm(m[1]), end: hm(m[2]) };
}

/** A task line without its #noplan. */
function withoutNoPlan(line) {
  return line.replace(new RegExp(`\\s+#${NO_PLAN_TAG}(?![\\p{L}\\p{N}_/-])`, 'giu'), '');
}

/** A task line without its #est_…. */
function withoutEstimate(line) {
  return line.replace(EST_TAG, '');
}

function parseTask(line, path, lineNo) {
  const m = line.match(TASK_LINE);
  if (!m) return null;
  const status = m[1];
  const body = m[2];
  if (status === '-') return null; // cancelled
  const cut = body.search(SIGNIFIER);
  const tags = findTags(body);
  const est = [...body.matchAll(EST_TAG)][0];
  const desc = (cut >= 0 ? body.slice(0, cut) : body)
    .replace(EST_TAG, ' ')
    .replace(TAG, ' ')
    .replace(DAY_PLANNER_TIME, '')
    .replace(TASK_TIME, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return {
    key: `${path}::${desc}`,
    path,
    line: lineNo,
    raw: line,
    desc,
    priority: priorityOf(body),
    time: taskTime(body),
    tags: tags.filter(t => !isPlanTag(t)),
    noPlan: tags.some(t => t.toLowerCase() === NO_PLAN_TAG),
    estimate: est ? parseHours(est[2]) : null,
    done: status === 'x' || status === 'X',
    scheduled: dateAfter(body, '⏳'),
    due: dateAfter(body, '📅'),
    doneDate: dateAfter(body, '✅'),
  };
}

// ---------------------------------------------------------------------------
// Text matching

const STOP = new Set(('a an and the of to for in on at by with from into my our your is are be this that it as or vs via ' +
  're task tasks todo work on').split(' '));

function tokens(s) {
  return (s || '').toLowerCase().replace(/[_\-/#]/g, ' ')
    .split(/[^\p{L}\p{N}]+/u).filter(t => t.length > 1 && !STOP.has(t));
}

function uniqTokens(s) {
  return [...new Set(tokens(s))];
}

function norm(s) {
  return tokens(s).join(' ');
}

function sameWord(a, b) {
  if (a === b) return true;
  const min = Math.min(a.length, b.length);
  if (min < 4) return false;
  let i = 0;
  while (i < min && a[i] === b[i]) i++;
  return i >= 4 && i >= 0.75 * min; // write/writing, paper/papers
}

/** Dice similarity on token sets, tolerant of word endings. */
function similarity(a, b) {
  if (!a.length || !b.length) return 0;
  const ha = a.filter(w => b.some(x => sameWord(w, x))).length;
  const hb = b.filter(w => a.some(x => sameWord(w, x))).length;
  return (ha + hb) / (a.length + b.length);
}

function bump(map, key, by) {
  map.set(key, (map.get(key) || 0) + by);
}

function topEntry(map) {
  let best = null;
  for (const [k, v] of map) if (!best || v > best[1]) best = [k, v];
  return best;
}

// ---------------------------------------------------------------------------
// Recurrence expansion (enough for typical calendar blocks)

const WEEKDAY_RRULE = { SU: 0, MO: 1, TU: 2, WE: 3, TH: 4, FR: 5, SA: 6 };
const WEEKDAY_FC = { U: 0, M: 1, T: 2, W: 3, R: 4, F: 5, S: 6 };

function parseRRule(str) {
  const line = (str || '').split(/\r?\n/).find(l => /FREQ=/.test(l)) || '';
  const parts = {};
  for (const p of line.replace(/^RRULE:/, '').split(';')) {
    const [k, v] = p.split('=');
    if (k && v) parts[k.toUpperCase()] = v;
  }
  const known = new Set(['FREQ', 'INTERVAL', 'BYDAY', 'UNTIL', 'COUNT', 'BYMONTHDAY', 'BYMONTH', 'WKST']);
  const unsupported = Object.keys(parts).filter(k => !known.has(k));
  if (parts.FREQ && !['DAILY', 'WEEKLY', 'MONTHLY', 'YEARLY'].includes(parts.FREQ)) unsupported.push(`FREQ=${parts.FREQ}`);
  const nums = v => (v ? v.split(',').map(Number).filter(n => !Number.isNaN(n) && n !== 0) : null);
  return {
    freq: parts.FREQ,
    interval: parseInt(parts.INTERVAL || '1', 10) || 1,
    // "2TU" = 2nd Tuesday, "-1FR" = last Friday, "MO" = every Monday
    byDay: parts.BYDAY ? parts.BYDAY.split(',').map(x => {
      const m = x.trim().match(/^([+-]?\d+)?([A-Z]{2})$/);
      return m && WEEKDAY_RRULE[m[2]] !== undefined ? { day: WEEKDAY_RRULE[m[2]], nth: m[1] ? parseInt(m[1], 10) : 0 } : null;
    }).filter(Boolean) : null,
    byMonthDay: nums(parts.BYMONTHDAY),
    byMonth: nums(parts.BYMONTH),
    wkst: WEEKDAY_RRULE[parts.WKST] ?? 1,
    until: parts.UNTIL ? moment(parts.UNTIL.slice(0, 8), 'YYYYMMDD').format('YYYY-MM-DD') : null,
    count: parts.COUNT ? parseInt(parts.COUNT, 10) : null,
    unsupported,
    text: line.replace(/^RRULE:/, ''),
  };
}

/** nth weekday of its month: 2 = second, -1 = last; 0 = any. */
function nthWeekdayOk(d, nth) {
  if (!nth) return true;
  if (nth > 0) return Math.ceil(d.date() / 7) === nth;
  return Math.ceil((d.daysInMonth() - d.date() + 1) / 7) === -nth;
}

function monthDayOk(d, list) {
  return list.some(n => (n > 0 ? d.date() === n : d.date() === d.daysInMonth() + n + 1));
}

/** Returns ISO dates in [from, to) on which the rule fires ([] for rules it can't follow). */
function expandDates(rule, startDate, from, to) {
  if (!startDate || !rule.freq || (rule.unsupported && rule.unsupported.length)) return [];
  const start = moment(startDate, 'YYYY-MM-DD');
  const weekStartOf = m => m.clone().subtract((m.day() - (rule.wkst ?? 1) + 7) % 7, 'days');
  const startWeek = weekStartOf(start);
  const matches = d => {
    if (rule.byMonth && !rule.byMonth.includes(d.month() + 1)) return false;
    if (rule.freq === 'DAILY') {
      return d.diff(start, 'days') % rule.interval === 0 && (!rule.byDay || rule.byDay.some(x => x.day === d.day()));
    }
    if (rule.freq === 'WEEKLY') {
      const days = rule.byDay && rule.byDay.length ? rule.byDay.map(x => x.day) : [start.day()];
      const weeks = Math.round(weekStartOf(d).diff(startWeek, 'days') / 7);
      return days.includes(d.day()) && weeks % rule.interval === 0;
    }
    if (rule.freq === 'MONTHLY') {
      const months = (d.year() - start.year()) * 12 + d.month() - start.month();
      if (months % rule.interval) return false;
      if (rule.byMonthDay) return monthDayOk(d, rule.byMonthDay);
      if (rule.byDay) return rule.byDay.some(x => x.day === d.day() && nthWeekdayOk(d, x.nth));
      return d.date() === start.date();
    }
    if (rule.freq === 'YEARLY') {
      if ((d.year() - start.year()) % rule.interval) return false;
      if (!rule.byMonth && d.month() !== start.month()) return false;
      if (rule.byMonthDay) return monthDayOk(d, rule.byMonthDay);
      if (rule.byDay) return rule.byDay.some(x => x.day === d.day() && nthWeekdayOk(d, x.nth));
      return d.date() === start.date();
    }
    return false;
  };
  const out = [];
  let n = 0;
  for (let d = start.clone(); d.isBefore(to); d.add(1, 'day')) {
    const iso = d.format('YYYY-MM-DD');
    if (rule.until && iso > rule.until) break;
    if (!matches(d)) continue;
    n++;
    if (rule.count && n > rule.count) break;
    if (!d.isBefore(from)) out.push(iso);
  }
  return out;
}

/** Full Calendar's own (note-based) repeating events, as an RRULE-like rule. */
function fcRecurringToRule(ev) {
  const base = { interval: ev.repeatInterval || 1, until: ev.endRecur || null, unsupported: [] };
  if (ev.fcrDaily) return { ...base, freq: 'DAILY' };
  if (ev.daysOfWeek && ev.daysOfWeek.length) {
    return { ...base, freq: 'WEEKLY', byDay: ev.daysOfWeek.map(d => ({ day: typeof d === 'number' ? d : WEEKDAY_FC[d], nth: 0 })) };
  }
  if (ev.repeatOn && ev.repeatOn.weekday !== undefined) {
    return { ...base, freq: 'MONTHLY', byDay: [{ day: Number(ev.repeatOn.weekday), nth: Number(ev.repeatOn.week) || 0 }] };
  }
  if (ev.month && ev.dayOfMonth) return { ...base, freq: 'YEARLY', byMonth: [Number(ev.month)], byMonthDay: [Number(ev.dayOfMonth)] };
  if (ev.dayOfMonth) return { ...base, freq: 'MONTHLY', byMonthDay: [Number(ev.dayOfMonth)] };
  return { ...base, freq: null, unsupported: ['unknown repeat pattern'] };
}

function atTime(date, time) {
  return moment(`${date} ${time}`, ['YYYY-MM-DD HH:mm', 'YYYY-MM-DD H:mm', 'YYYY-MM-DD hh:mm a', 'YYYY-MM-DD h:mm a']);
}

// ---------------------------------------------------------------------------

function csvCell(v) {
  const s = v === null || v === undefined ? '' : String(v);
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

function fmtHours(h) {
  return h >= 10 ? h.toFixed(0) : h.toFixed(1).replace(/\.0$/, '');
}

function plural(n, word) {
  return `${n} ${word}${n === 1 ? '' : 's'}`;
}

/** Stable string for a choice, used as <select> value. */
function choiceValue(c) {
  if (!c) return '';
  if (c.kind === 'task') return `task:${c.task.key}`;
  if (c.kind === 'tag') return `tag:${c.tags.join(' ')}`;
  if (c.kind === 'mix') return `mix:${c.tasks.map(t => t.key).join('|')}#${c.tags.join(' ')}`;
  return 'none';
}

/** Tasks and tags in a label, whatever its kind. */
function choiceParts(c) {
  if (!c || c.kind === 'none') return { tasks: [], tags: [] };
  if (c.kind === 'task') return { tasks: [c.task], tags: [] };
  if (c.kind === 'tag') return { tasks: [], tags: c.tags };
  return { tasks: c.tasks, tags: c.tags };
}

/** The simplest label for a set of tasks and tags: one task, tags only, or a mix. */
function makeChoice(tasks, tags) {
  if (!tasks.length && !tags.length) return null;
  if (tasks.length === 1 && !tags.length) return { kind: 'task', task: tasks[0] };
  if (!tasks.length) return { kind: 'tag', tags };
  return { kind: 'mix', tasks, tags };
}

/** A confirmed label as it's saved in `annotations`. */
function labelEntry(block, choice) {
  const parts = choiceParts(choice);
  return {
    kind: choice.kind,
    task: choice.kind === 'task' ? choice.task.key : undefined,
    taskDesc: choice.kind === 'task' ? choice.task.desc : undefined,
    taskPath: choice.kind === 'task' ? choice.task.path : undefined,
    tasks: choice.kind === 'mix' ? parts.tasks.map(t => ({ key: t.key, desc: t.desc, path: t.path, tags: t.tags })) : undefined,
    extraTags: choice.kind === 'mix' ? parts.tags : undefined,
    // All tags involved, for learning and grouping.
    tags: [...new Set([...parts.tasks.flatMap(t => t.tags), ...parts.tags])],
    title: block.title,
    date: block.date,
  };
}

function hashes(tags) {
  return tags.map(t => '#' + t).join(' ');
}

function choiceLabel(c) {
  if (!c) return 'Unattached';
  if (c.kind === 'task') return c.task.desc;
  if (c.kind === 'tag') return `${hashes(c.tags)} (${c.tags.length > 1 ? 'tags' : 'tag'} only)`;
  if (c.kind === 'mix') return [...c.tasks.map(t => t.desc), ...c.tags.map(t => '#' + t)].join(' + ');
  return 'Not task work';
}

// ---------------------------------------------------------------------------
// Tag groups: user-defined ways to roll tags up ("Project", "Role", ...)
//
//   Project: uist2026, chi2026, phd
//   Role: postdoc (uist2026, chi2026), faculty (teaching)
//
// A value matches its own tag or any listed in parentheses; nested tags
// (#phd/thesis) match their parent. Within one group a block counts once.

function splitTopLevel(text) {
  const out = [];
  let depth = 0;
  let cur = '';
  for (const ch of text) {
    if (ch === '(') depth++;
    if (ch === ')') depth = Math.max(0, depth - 1);
    if (ch === ',' && depth === 0) { out.push(cur); cur = ''; } else cur += ch;
  }
  out.push(cur);
  return out.map(x => x.trim()).filter(Boolean);
}

function parseTagGroups(text) {
  const groups = [];
  for (const line of (text || '').split('\n')) {
    const i = line.indexOf(':');
    if (i < 1) continue;
    const name = line.slice(0, i).trim();
    const values = splitTopLevel(line.slice(i + 1)).map(part => {
      const m = part.match(/^#?([^\s(]+)\s*(?:\((.*)\))?$/);
      if (!m) return null;
      const extra = (m[2] || '').split(/[\s,]+/).map(x => x.replace(/^#/, '')).filter(Boolean);
      return { name: m[1], aliases: [m[1], ...extra].map(x => x.toLowerCase()) };
    }).filter(Boolean);
    if (name && values.length) groups.push({ name, values });
  }
  return groups;
}

const PROJECT_TAG = /^projects?[_/-]([^/]+)/i; // #project_chi2026, #project_chi2026/writing -> chi2026

/** Your tag groups, plus Project made from #project_… tags unless you defined one yourself. */
function tagGroupsOf(settings) {
  const groups = parseTagGroups(settings.tagGroups);
  if (groups.some(g => /^projects?$/i.test(g.name))) return groups;
  return [...groups, { name: 'Project', values: [], pattern: PROJECT_TAG }];
}

/** The values of a group made from a tag pattern, among `tags`, in a fixed order. */
function patternValues(tags, pattern) {
  const out = new Map();
  for (const t of [...tags].sort()) {
    const m = t.match(pattern);
    if (!m) continue;
    const name = m[1].toLowerCase();
    if (!out.has(name)) out.set(name, { name, tag: m[0], aliases: [] });
    out.get(name).aliases.push(t);
  }
  return [...out.values()].sort((a, b) => a.name.localeCompare(b.name));
}

function tagValue(tags, group) {
  if (group.pattern) {
    const m = tags.map(t => t.match(group.pattern)).find(Boolean);
    return m ? m[1].toLowerCase() : null;
  }
  const lower = tags.map(t => t.toLowerCase());
  for (const v of group.values) {
    if (lower.some(t => v.aliases.some(a => t === a || t.startsWith(a + '/')))) return v.name;
  }
  return null;
}

/** "Work: meeting, writing, #postdoc" -> { name, words, tags }, at most 8 (one colour each). */
function parseAreas(text) {
  const out = [];
  for (const line of (text || '').split('\n')) {
    const i = line.indexOf(':');
    const name = (i < 0 ? line : line.slice(0, i)).trim();
    if (!name || out.some(a => a.name.toLowerCase() === name.toLowerCase())) continue;
    const parts = i < 0 ? [] : line.slice(i + 1).split(',').map(x => x.trim()).filter(Boolean);
    out.push({
      name,
      tags: parts.filter(x => x.startsWith('#')).map(x => x.slice(1).toLowerCase()),
      words: [...new Set(parts.filter(x => !x.startsWith('#')).flatMap(tokens))],
    });
  }
  return out.slice(0, 8);
}

/** The ways the charts can be grouped: Area, each tag group, then Tag, Task, Calendar. */
function dimensions(settings) {
  return [
    { id: 'area', label: 'Area' },
    ...tagGroupsOf(settings).map(g => ({ id: `group:${g.name}`, label: g.name, group: g })),
    { id: 'tag', label: 'Tag' },
    { id: 'task', label: 'Task' },
    { id: 'calendar', label: 'Calendar' },
  ];
}

function findDimension(settings, ref) {
  const dims = dimensions(settings);
  const r = (ref || '').toLowerCase();
  return dims.find(d => d.id.toLowerCase() === r || d.label.toLowerCase() === r) || dims[0];
}

/** What a block counts toward in the Task view; several tasks split its hours evenly. */
function taskLeaves(b) {
  if (b.tasks && b.tasks.length) return b.tasks.map(t => ({ key: t.key, label: t.desc, task: t, share: 1 / b.tasks.length }));
  if (b.choice && b.choice.kind === 'tag') {
    return [{ key: choiceValue(b.choice), label: `${hashes(b.choice.tags)} (no specific task)`, muted: true, share: 1 }];
  }
  return [{ key: b.choice ? '~none' : '~open', label: b.choice ? 'Not task work' : 'Unattached', muted: true, share: 1 }];
}

/** Rows of { label, hours, n, unconfirmed, muted, children } for one dimension. */
function buildTree(blocks, dim) {
  const top = new Map();
  const add = (map, g0, b, h) => {
    if (!map.has(g0.key)) map.set(g0.key, { ...g0, hours: 0, n: 0, unconfirmed: 0, kids: new Map() });
    const g = map.get(g0.key);
    g.hours += h;
    g.n++;
    if (b.status !== 'confirmed') g.unconfirmed += h;
    return g;
  };
  const addWithTasks = (g0, b, h) => {
    const g = add(top, g0, b, h);
    for (const leaf of taskLeaves(b)) add(g.kids, leaf, b, h * leaf.share);
  };
  for (const b of blocks) {
    if (dim.id === 'task') {
      for (const leaf of taskLeaves(b)) add(top, leaf, b, b.hours * leaf.share);
      continue;
    }
    if (dim.id === 'tag') {
      // Each tag gets the block's full hours, so this view can sum past the total.
      const tags = b.tags.length ? [...new Set(b.tags)] : [null];
      for (const tg of tags) {
        addWithTasks(tg ? { key: tg, label: `#${tg}` } : { key: '~', label: 'Untagged', muted: true }, b, b.hours);
      }
      continue;
    }
    let g0;
    if (dim.id === 'area') {
      g0 = b.area ? { key: b.area, label: b.area } : { key: '~', label: 'Unsorted', muted: true };
    } else if (dim.id === 'calendar') {
      g0 = { key: b.calendarId, label: b.calendar };
    } else {
      const v = tagValue(b.tags, dim.group);
      g0 = v ? { key: v, label: v } : { key: '~', label: `No ${dim.label.toLowerCase()}`, muted: true };
    }
    addWithTasks(g0, b, b.hours);
  }
  const order = (a, b) => (a.muted ? 1 : 0) - (b.muted ? 1 : 0) || b.hours - a.hours;
  return [...top.values()].sort(order).map(r => ({ ...r, children: [...r.kids.values()].sort(order) }));
}

/**
 * Horizontal bars with expandable children. Child bars share the parent scale,
 * so a task's bar shows its share of the group. `value(row)`: more text after a
 * group's hours. `under(list, row)`: may add a line below a group.
 */
function renderTree(container, rows, { isOpen, toggle, tip, openTask, color = null, value = null, under = null }) {
  const max = Math.max(...rows.map(r => r.hours), 0.0001);
  const list = container.createDiv({ cls: 'wtl-hbars' });
  const bar = (row, r, cls) => {
    const label = row.createDiv({ cls: 'wtl-hbar-label' });
    label.createSpan({ text: r.label });
    if (r.task && !r.task.ghost && openTask) {
      label.addClass('is-link');
      label.onclick = e => { e.stopPropagation(); openTask(r.task); };
    }
    const fill = row.createDiv({ cls: 'wtl-hbar-track' }).createDiv({ cls: `wtl-hbar ${cls}${r.muted ? ' is-muted' : ''}` });
    fill.style.width = `${(r.hours / max) * 100}%`;
    if (color && cls === '' && !r.muted && hasColor(color, r.key)) paint(fill, color, r.key);
    row.createDiv({ cls: 'wtl-hbar-value', text: `${fmtHours1(r.hours)} h${(value && cls === '' && value(r)) || ''}` });
    const pend = r.unconfirmed ? `\n${r.unconfirmed.toFixed(2)} h not yet confirmed` : '';
    tip(row, `${r.label}\n${r.hours.toFixed(2)} h · ${plural(r.n, 'block')}${pend}`);
    return label;
  };
  for (const r of rows) {
    const row = list.createDiv({ cls: 'wtl-hbar-row' });
    const kids = r.children || [];
    if (!kids.length) {
      row.createSpan({ cls: 'wtl-caret is-empty' });
      bar(row, r, '');
      if (under) under(list, r);
      continue;
    }
    row.addClass('is-group');
    const caret = row.createSpan({ cls: 'wtl-caret', text: '▸' });
    bar(row, r, '');
    if (under) under(list, r);
    const box = list.createDiv({ cls: 'wtl-tree-children' });
    for (const c of kids) {
      const crow = box.createDiv({ cls: 'wtl-hbar-row is-child' });
      crow.createSpan({ cls: 'wtl-caret is-empty' });
      bar(crow, c, 'is-child');
    }
    const sync = () => {
      const open = isOpen(r.key);
      box.toggleClass('is-open', open);
      caret.toggleClass('is-open', open);
      row.setAttr('aria-expanded', String(open));
    };
    row.onclick = () => { toggle(r.key); sync(); };
    sync();
  }
}

// ---------------------------------------------------------------------------
// Daily views: columns (how much) and timeline (when)

const sumHours = bs => bs.reduce((a, b) => a + b.hours, 0);
/** A block is reviewed once both its label and its area are confirmed. */
const needsReview = b => b.status !== 'confirmed' || b.areaStatus !== 'confirmed';
const isOther = b => !!(b.choice && b.choice.kind === 'none'); // "Not task work"

function dayRows(report) {
  const days = [];
  for (let d = report.start.clone(); d.isBefore(report.end); d.add(1, 'day')) {
    const iso = d.format('YYYY-MM-DD');
    const blocks = report.blocks.filter(b => b.date === iso);
    const other = sumHours(blocks.filter(isOther));
    const total = sumHours(blocks);
    days.push({ day: d.clone(), iso, blocks, work: total - other, other, total });
  }
  return days;
}

function hourOf(m) {
  return m.hours() + m.minutes() / 60;
}

function dayTip(d) {
  const lines = [d.day.format('ddd MMM D'), `${d.work.toFixed(2)} h work`];
  if (d.other) lines.push(`${d.other.toFixed(2)} h not task work`);
  if (d.blocks.length) {
    const first = d.blocks.reduce((a, b) => (b.start.isBefore(a.start) ? b : a));
    const last = d.blocks.reduce((a, b) => (b.end.isAfter(a.end) ? b : a));
    lines.push(`${first.start.format('h:mma')} – ${last.end.format('h:mma')} · ${plural(d.blocks.length, 'block')}`);
  }
  return lines.join('\n');
}

function legend(container, items) {
  const lg = container.createDiv({ cls: 'wtl-legend' });
  for (const [cls, label] of items) {
    const it = lg.createSpan({ cls: 'wtl-legend-item' });
    it.createSpan({ cls: `wtl-swatch ${cls}` });
    it.createSpan({ text: label });
  }
}

// Categorical colours: the validated 8-slot palette (light/dark steps live in
// styles.css as --wtl-c1..8). Stacks follow slot order, which is what keeps
// neighbouring colours distinguishable, including for colour-blind readers.
const SLOTS = 8;
// Same hexes as styles.css; used to keep palette colours away from your own tag colours.
const SLOT_HEX = {
  light: ['#2a78d6', '#eb6834', '#1baf7a', '#eda100', '#e87ba4', '#008300', '#4a3aa7', '#e34948'],
  dark: ['#3987e5', '#d95926', '#199e70', '#c98500', '#d55181', '#008300', '#9085e9', '#e66767'],
};

function toRgb(c) {
  if (c.startsWith('#')) return [1, 3, 5].map(i => parseInt(c.slice(i, i + 2), 16));
  const m = c.match(/(\d+),\s*(\d+),\s*(\d+)/);
  return m ? [m[1], m[2], m[3]].map(Number) : [0, 0, 0];
}

/** OKLab, for perceptual colour distance. */
function oklab(c) {
  const [r, g, b] = toRgb(c).map(v => {
    v /= 255;
    return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  });
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  const z = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  return [
    0.2104542553 * l + 0.7936177850 * m - 0.0040720468 * z,
    1.9779984951 * l - 2.4285922050 * m + 0.4505937099 * z,
    0.0259040371 * l + 0.7827717662 * m - 0.8086757660 * z,
  ];
}

/** Perceptual distance (OKLab x100); under 15 two chart colours are too easy to confuse. */
function colourDistance(a, b) {
  const [p, q] = [oklab(a), oklab(b)];
  return 100 * Math.hypot(p[0] - q[0], p[1] - q[1], p[2] - q[2]);
}

/** Of the free palette slots, the one furthest from every colour already on screen. */
function furthestSlot(free, onScreen, theme) {
  let best = free[0];
  let bestD = -1;
  for (const n of free) {
    const d = onScreen.length ? Math.min(...onScreen.map(c => colourDistance(SLOT_HEX[theme][n - 1], c))) : Infinity;
    if (d > bestD) { bestD = d; best = n; }
  }
  return best;
}

/**
 * The categories a block counts toward in the daily charts, as [{ key, label, share }].
 * Shares add up to 1 so days never inflate: in the Tag view a block with two tags
 * gives each half its hours. "Not task work" is left out of the coloured charts.
 */
function blockCategories(b, dim) {
  // Areas cover all your time (meals, gym...), so nothing is left out there.
  if (dim.id === 'area') return [b.area ? { key: b.area, label: b.area, share: 1 } : { key: '~', label: 'Unsorted', share: 1 }];
  if (isOther(b)) return [];
  if (dim.id === 'tag') {
    const tags = [...new Set(b.tags)];
    if (!tags.length) return [{ key: '~', label: 'Untagged', share: 1 }];
    return tags.map(t => ({ key: t, label: `#${t}`, share: 1 / tags.length }));
  }
  if (dim.id === 'calendar') return [{ key: b.calendarId, label: b.calendar, share: 1 }];
  if (dim.id === 'task') return taskLeaves(b).map(l => ({ key: l.key, label: l.label, share: l.share }));
  const v = tagValue(b.tags, dim.group);
  return [v ? { key: v, label: v, share: 1 } : { key: '~', label: `No ${dim.label.toLowerCase()}`, share: 1 }];
}

/** Per-day hours by category, with colour slots resolved; uncoloured keys fold into one grey bucket. */
function categoryDays(report, color) {
  const days = dayRows(report);
  const labels = new Map();
  const week = new Map();
  for (const d of days) {
    d.cats = new Map();
    for (const b of d.blocks) {
      for (const c of blockCategories(b, color.dim)) {
        labels.set(c.key, c.label);
        const k = hasColor(color, c.key) ? c.key : '~other';
        bump(d.cats, k, b.hours * c.share);
        bump(week, c.key, b.hours * c.share);
      }
    }
  }
  for (const d of days) d.shown = [...d.cats.values()].reduce((a, h) => a + h, 0);
  const folded = [...week.keys()].filter(k => !hasColor(color, k));
  const otherLabel = folded.length === 1 ? labels.get(folded[0]) : 'Other';
  // Legend order = stack order = slot order; grey bucket last.
  // Your own tag colours first (biggest first), then palette colours in slot order.
  const custom = [...week.keys()].filter(k => color.custom.has(k)).sort((a, b) => week.get(b) - week.get(a));
  const pal = [...week.keys()].filter(k => !color.custom.has(k) && color.slots.has(k)).sort((a, b) => color.slots.get(a) - color.slots.get(b));
  const series = [...custom, ...pal].map(k => ({ key: k, label: labels.get(k), hours: week.get(k) }));
  if (folded.length) {
    series.push({ key: '~other', label: otherLabel, slot: null, hours: folded.reduce((a, k) => a + week.get(k), 0), folded: folded.map(k => labels.get(k)) });
  }
  return { days, series };
}

const swatchClass = slot => (slot ? `wtl-c${slot}` : 'is-neutral');
const hasColor = (color, key) => color.custom.has(key) || color.slots.has(key);

/** Colour an element for a category: your tag colour, else a palette slot, else grey. */
function paint(el, color, key) {
  if (color.custom.has(key)) el.style.background = color.custom.get(key);
  else el.addClass(swatchClass(color.slots.get(key)));
}

/** Height for one stacked segment: its share of the track minus its share of the 2px gaps. */
function segHeight(h, max, n) {
  const f = h / max;
  return `calc(${f * 100}% - ${(f * 2 * Math.max(0, n - 1)).toFixed(2)}px)`;
}

/** Legend values: always one decimal ("10.5 h", "3 h"). */
function fmtHours1(h) {
  return h.toFixed(1).replace(/\.0$/, '');
}

/** Hours per day as columns: plain (work + "not task work"), or stacked by category. */
function renderDays(container, report, tip, color = null) {
  const days = dayRows(report);
  if (color && color.dim.id === 'area') {
    const total = days.reduce((a, d) => a + d.total, 0);
    const active = days.filter(d => d.total > 0);
    const parts = [`${fmtHours(total)} h logged`];
    if (active.length) parts.push(`${fmtHours(total / active.length)} h a day on average`);
    container.createDiv({ cls: 'wtl-days-summary', text: parts.join(' · ') });
    return renderCategoryDays(container, report, tip, color, moment().format('YYYY-MM-DD'));
  }
  const work = days.reduce((a, d) => a + d.work, 0);
  const active = days.filter(d => d.work > 0);
  const busiest = active.reduce((a, d) => (!a || d.work > a.work ? d : a), null);
  const parts = [`${fmtHours(work)} h of work`];
  if (active.length) parts.push(`${fmtHours(work / active.length)} h avg over ${plural(active.length, 'day')}`);
  if (busiest && active.length > 1) parts.push(`most on ${busiest.day.format('ddd')} (${fmtHours(busiest.work)} h)`);
  container.createDiv({ cls: 'wtl-days-summary', text: parts.join(' · ') });

  const today = moment().format('YYYY-MM-DD');
  if (color) return renderCategoryDays(container, report, tip, color, today);

  const max = Math.max(1, ...days.map(d => d.total));
  const cols = container.createDiv({ cls: 'wtl-days' });
  for (const d of days) {
    const col = cols.createDiv({ cls: 'wtl-day' + (d.iso === today ? ' is-today' : '') + (d.total ? '' : ' is-empty') });
    col.createDiv({ cls: 'wtl-day-value', text: d.work ? fmtHours(d.work) : '' });
    const track = col.createDiv({ cls: 'wtl-day-track' });
    const segs = [];
    if (d.work) segs.push(['', d.work]);
    if (d.other) segs.push([' is-other', d.other]);
    segs.forEach(([cls, h], i) => {
      const seg = track.createDiv({ cls: `wtl-day-seg${cls}${i === segs.length - 1 ? ' is-top' : ''}` });
      seg.style.height = segHeight(h, max, segs.length);
    });
    col.createDiv({ cls: 'wtl-day-label', text: d.day.format('ddd') });
    col.createDiv({ cls: 'wtl-day-sub', text: d.day.format('D') });
    tip(col, dayTip(d));
  }
  if (days.some(d => d.other)) legend(container, [['', 'Work'], ['is-other', 'Not task work']]);
}

function renderCategoryDays(container, report, tip, color, today) {
  const { days, series } = categoryDays(report, color);
  const all = color.dim.id === 'area';
  const max = Math.max(1, ...days.map(d => d.shown));
  const cols = container.createDiv({ cls: 'wtl-days' });
  for (const d of days) {
    const col = cols.createDiv({ cls: 'wtl-day' + (d.iso === today ? ' is-today' : '') + (d.shown ? '' : ' is-empty') });
    col.createDiv({ cls: 'wtl-day-value', text: d.shown ? fmtHours(d.shown) : '' });
    const track = col.createDiv({ cls: 'wtl-day-track' });
    const segs = series.filter(sr => d.cats.get(sr.key));
    segs.forEach((sr, i) => {
      const seg = track.createDiv({ cls: `wtl-day-seg${i === segs.length - 1 ? ' is-top' : ''}` });
      paint(seg, color, sr.key);
      seg.style.height = segHeight(d.cats.get(sr.key), max, segs.length);
    });
    col.createDiv({ cls: 'wtl-day-label', text: d.day.format('ddd') });
    col.createDiv({ cls: 'wtl-day-sub', text: d.day.format('D') });
    const lines = [d.day.format('ddd MMM D'), `${d.shown.toFixed(2)} h${all ? '' : ' work'}`];
    for (const sr of [...segs].reverse()) lines.push(`  ${sr.label}  ${d.cats.get(sr.key).toFixed(2)} h`);
    if (d.other && !all) lines.push(`not task work ${d.other.toFixed(2)} h (not shown)`);
    tip(col, lines.join('\n'));
  }
  // Legend doubles as the labels: colour plus the week's hours as text.
  const lg = container.createDiv({ cls: 'wtl-legend is-wrap' });
  for (const sr of series) {
    const it = lg.createSpan({ cls: 'wtl-legend-item' });
    paint(it.createSpan({ cls: 'wtl-swatch' }), color, sr.key);
    it.createSpan({ text: sr.label });
    it.createSpan({ cls: 'wtl-legend-value', text: `${fmtHours1(sr.hours)} h` });
    if (sr.folded && sr.folded.length > 1) it.setAttr('aria-label', sr.folded.join(', '));
  }
  const hidden = all ? 0 : days.reduce((a, d) => a + d.other, 0);
  const notes = [];
  if (hidden) notes.push(`Not task work (${fmtHours1(hidden)} h) isn't shown.`);
  if (color.dim.id === 'tag' && report.blocks.some(b => b.tags.length > 1)) notes.push('Blocks with several tags are split evenly between them.');
  if (notes.length) container.createDiv({ cls: 'wtl-muted wtl-days-note', text: notes.join(' ') });
}

/** One row per day across the hours of the day; each block where it happened. */
function renderTimeline(container, report, tip, color = null) {
  const days = dayRows(report);
  let lo = 24;
  let hi = 0;
  for (const b of report.blocks) {
    const s0 = hourOf(b.start);
    const e0 = b.end.isSame(b.start, 'day') ? hourOf(b.end) : 24;
    lo = Math.min(lo, Math.floor(s0));
    hi = Math.max(hi, Math.ceil(e0));
  }
  // Always show at least a 9–5 frame so short weeks still read as a workday.
  lo = Math.min(lo, 9);
  hi = Math.max(hi, 17);
  const span = hi - lo;
  const step = span > 12 ? 3 : 2;
  const pct = h => `${((h - lo) / span) * 100}%`;

  const wrap = container.createDiv({ cls: 'wtl-timeline' });
  const axis = wrap.createDiv({ cls: 'wtl-tl-row wtl-tl-axis' });
  axis.createDiv({ cls: 'wtl-tl-label' });
  const ticks = axis.createDiv({ cls: 'wtl-tl-track' });
  for (let h = Math.ceil(lo / step) * step; h <= hi; h += step) {
    const t = ticks.createSpan({ cls: 'wtl-tl-tick', text: moment({ hour: h % 24 }).format('ha') });
    t.style.left = pct(h);
  }
  axis.createDiv({ cls: 'wtl-tl-total' });

  const today = moment().format('YYYY-MM-DD');
  for (const d of days) {
    const row = wrap.createDiv({ cls: 'wtl-tl-row' + (d.iso === today ? ' is-today' : '') });
    row.createDiv({ cls: 'wtl-tl-label', text: d.day.format('ddd D') });
    const track = row.createDiv({ cls: 'wtl-tl-track' });
    for (let h = Math.ceil(lo / step) * step; h <= hi; h += step) {
      track.createDiv({ cls: 'wtl-tl-grid' }).style.left = pct(h);
    }
    for (const b of d.blocks) {
      const s0 = hourOf(b.start);
      const e0 = b.end.isSame(b.start, 'day') ? hourOf(b.end) : 24;
      const byArea = color && color.dim.id === 'area';
      const rect = track.createDiv({ cls: 'wtl-tl-block' + (isOther(b) && !byArea ? ' is-other' : '') });
      if (color && (byArea || !isOther(b))) {
        // Coloured by its largest category (first, for an even split).
        const cats = blockCategories(b, color.dim);
        paint(rect, color, cats.length && hasColor(color, cats[0].key) ? cats[0].key : '~other');
      }
      rect.style.left = pct(s0);
      rect.style.width = `${((e0 - s0) / span) * 100}%`;
      const label = b.choice ? choiceLabel(b.choice) : 'Unattached';
      const area = b.area ? `\n${b.area}${b.areaStatus === 'confirmed' ? '' : ' (suggested)'}` : '';
      tip(rect, `${b.title}\n${b.start.format('ddd h:mm')}–${b.end.format('h:mma')} · ${fmtHours(b.hours)} h\n${label}${area}`);
    }
    const rowTotal = color && color.dim.id === 'area' ? d.total : d.work;
    row.createDiv({ cls: 'wtl-tl-total', text: rowTotal ? `${fmtHours(rowTotal)} h` : '' });
  }
  if (color) {
    const { series } = categoryDays(report, color);
    const lg = container.createDiv({ cls: 'wtl-legend is-wrap' });
    for (const sr of series) {
      const it = lg.createSpan({ cls: 'wtl-legend-item' });
      paint(it.createSpan({ cls: 'wtl-swatch' }), color, sr.key);
      it.createSpan({ text: sr.label });
      it.createSpan({ cls: 'wtl-legend-value', text: `${fmtHours1(sr.hours)} h` });
    }
    if (color.dim.id !== 'area' && report.blocks.some(isOther)) {
      const it = lg.createSpan({ cls: 'wtl-legend-item' });
      it.createSpan({ cls: 'wtl-swatch is-other is-outline' });
      it.createSpan({ text: 'Not task work' });
    }
  } else if (report.blocks.some(isOther)) {
    legend(container, [['', 'Work'], ['is-other', 'Not task work']]);
  }
}

/**
 * Agenda: just what's planned, as a short list per day. Days without blocks are
 * skipped; `fromToday` drops earlier days. Dots use the area colours.
 */
function renderAgenda(container, report, tip, color, { fromToday = false } = {}) {
  const today = moment().format('YYYY-MM-DD');
  const days = dayRows(report).filter(d => d.blocks.length && (!fromToday || d.iso >= today));
  const list = container.createDiv({ cls: 'wtl-agenda' });
  if (!days.length) {
    list.createDiv({ cls: 'wtl-muted', text: fromToday ? 'Nothing else planned this week.' : 'Nothing planned this week.' });
    return;
  }
  for (const d of days) {
    const day = list.createDiv({ cls: 'wtl-agenda-day' + (d.iso === today ? ' is-today' : '') + (d.iso < today ? ' is-past' : '') });
    const head = day.createDiv({ cls: 'wtl-agenda-head' });
    head.createSpan({ cls: 'wtl-agenda-date', text: d.iso === today ? `Today · ${d.day.format('ddd MMM D')}` : d.day.format('ddd MMM D') });
    head.createSpan({ cls: 'wtl-agenda-total', text: `${fmtHours1(d.total)} h` });
    for (const b of [...d.blocks].sort((x, y) => x.start - y.start)) {
      const row = day.createDiv({ cls: 'wtl-agenda-row' });
      row.createSpan({ cls: 'wtl-agenda-time', text: `${b.start.format('h:mm')}–${b.end.format('h:mma')}` });
      const dot = row.createSpan({ cls: 'wtl-agenda-dot' });
      if (color) paint(dot, color, b.area && hasColor(color, b.area) ? b.area : '~other');
      const main = row.createSpan({ cls: 'wtl-agenda-main' });
      main.createSpan({ cls: 'wtl-agenda-title', text: b.title });
      if (b.choice && b.choice.kind !== 'none') {
        const label = b.choice.kind === 'tag' ? hashes(b.choice.tags) : choiceLabel(b.choice);
        main.createSpan({ cls: 'wtl-agenda-label' + (b.status === 'confirmed' ? '' : ' is-pending'), text: label });
      }
      row.createSpan({ cls: 'wtl-agenda-hours', text: `${fmtHours1(b.hours)} h` });
      const area = b.area ? `\n${b.area}${b.areaStatus === 'confirmed' ? '' : ' (suggested)'}` : '';
      tip(row, `${b.title}\n${b.start.format('ddd h:mm')}–${b.end.format('h:mma')}${area}`);
    }
  }
  if (color) {
    const used = new Set(days.flatMap(d => d.blocks.map(b => b.area || '~other')));
    const lg = container.createDiv({ cls: 'wtl-legend is-wrap' });
    for (const [name] of color.slots) {
      if (!used.has(name)) continue;
      const it = lg.createSpan({ cls: 'wtl-legend-item' });
      paint(it.createSpan({ cls: 'wtl-swatch' }), color, name);
      it.createSpan({ text: name });
    }
    if (used.has('~other')) {
      const it = lg.createSpan({ cls: 'wtl-legend-item' });
      it.createSpan({ cls: 'wtl-swatch is-neutral' });
      it.createSpan({ text: 'Unsorted' });
    }
  }
}

/**
 * "▸ Breakdown": a folded section with a switcher (Area, groupings, Tag, Task,
 * Calendar) and expandable bars. `state` keeps open/dimension/expanded rows
 * across redraws for whoever owns it.
 */
function renderBreakdown(host, report, settings, state, { tip, openTask, title = 'Breakdown', colorsFor = null } = {}) {
  const det = host.createEl('details', { cls: 'wtl-details' });
  det.open = !!state.open;
  det.addEventListener('toggle', () => { state.open = det.open; });
  det.createEl('summary', { text: title });
  const seg = det.createDiv({ cls: 'wtl-seg wtl-breakdown-seg' });
  const body = det.createDiv();
  state.expanded = state.expanded || new Set();
  const draw = () => {
    const dim = findDimension(settings, state.dim || 'area');
    seg.empty();
    for (const d of dimensions(settings)) {
      const b = seg.createEl('button', { text: d.label, cls: d.id === dim.id ? 'is-active' : '' });
      b.onclick = e => { e.preventDefault(); state.dim = d.id; draw(); };
    }
    body.empty();
    renderTree(body, buildTree(report.blocks, dim), {
      isOpen: k => state.expanded.has(`${dim.id}|${k}`),
      toggle: k => {
        const key = `${dim.id}|${k}`;
        if (state.expanded.has(key)) state.expanded.delete(key); else state.expanded.add(key);
      },
      tip: tip || ((row, text) => row.setAttr('aria-label', text)),
      openTask,
      // Group bars wear their area/tag colour, matching the charts above.
      color: colorsFor ? colorsFor(dim) : null,
    });
  };
  draw();
  return det;
}

// Full Calendar reads Google calendars a year back, so that's as far as totals go.
const HISTORY_RANGES = [[4, '4 weeks'], [12, '12 weeks'], [26, '6 months'], [52, '1 year']];

/** What time spent can be grouped by (areas are for the week: this leaves out what isn't task work). */
function historyDimensions(settings) {
  return dimensions(settings).filter(d => d.id !== 'area');
}

/** The grouping called "Project", else your first one, else tags. */
function projectDimension(settings, ref = null) {
  const dims = historyDimensions(settings);
  const named = r => dims.find(d => d.id.toLowerCase() === r.toLowerCase() || d.label.toLowerCase() === r.toLowerCase());
  return (ref && named(ref)) || dims.find(d => d.group && /^projects?$/i.test(d.label)) || dims.find(d => d.group) || dims.find(d => d.id === 'tag');
}

/** "12 weeks", "6 months", "1 year" or a number of weeks, as weeks (1 to 52). */
function parseSpan(text) {
  const m = String(text || '').trim().match(/^(\d+)\s*(w|m|y)?/i);
  if (!m) return 12;
  const per = { w: 1, m: 52 / 12, y: 52 }[(m[2] || 'w').toLowerCase()];
  return Math.min(52, Math.max(1, Math.round(Number(m[1]) * per)));
}

/** Every value of a grouping you could pick: { name, tag }, `tag` being what puts a block in it. */
function groupChoices(group, tags) {
  return group.pattern ? patternValues(tags, group.pattern) : group.values.map(v => ({ name: v.name, tag: v.name }));
}

/** Where `spent` hours stand against a target { hours, by }: in words, and whether it's past its date and short. */
function targetStatus(spent, target, today) {
  const left = target.hours - spent;
  const bits = [`${fmtHours1(spent)} of ${fmtHours1(target.hours)} h (${Math.round((spent / target.hours) * 100)}%)`];
  let late = false;
  if (left <= 0) {
    bits.push('target reached');
  } else {
    bits.push(`${fmtHours1(left)} h to go`);
    if (target.by) {
      const days = moment(target.by).diff(moment(today), 'days') + 1; // the last day counts
      const by = moment(target.by).format('MMM D');
      late = days <= 0;
      bits.push(late ? `was due ${by}` : days <= 7 ? `by ${by}` : `${fmtHours1(left / (days / 7))} h a week until ${by}`);
    }
  }
  return { text: bits.join(' · '), late };
}

/** This week against a weekly pace, and the average of the 4 full weeks before it. */
function paceStatus(thisWeek, last4, weekly) {
  return `${fmtHours1(thisWeek)} of ${fmtHours1(weekly)} h this week · averaging ${fmtHours1(last4 / 4)} h over the last 4 weeks`;
}

/** Blocks to sort, alike ones together (same title, same label): [{ title, label, guess, blocks, hours }], most hours first. */
function sortGroups(blocks) {
  const out = new Map();
  for (const b of blocks) {
    const k = `${b.title.toLowerCase()}|${b.status}|${choiceValue(b.choice)}`;
    if (!out.has(k)) out.set(k, { title: b.title, label: b.choice ? choiceLabel(b.choice) : '', guess: b.status === 'suggested', blocks: [], hours: 0 });
    const g = out.get(k);
    g.blocks.push(b);
    g.hours += b.hours;
  }
  return [...out.values()].sort((a, b) => b.hours - a.hours);
}

/** Hours spent per project over many weeks. `state`: { weeks, dim, expanded }, kept between redraws. */
async function renderProjects(el, plugin, state) {
  const run = (state.run = (state.run || 0) + 1);
  state.expanded = state.expanded || new Set();
  const again = () => renderProjects(el, plugin, state);
  if (!el.childElementCount) el.createDiv({ cls: 'wtl-muted', text: 'Adding up your calendar…' });
  let data;
  try {
    data = await plugin.buildHistory(52); // all of it: targets count every hour, whatever range is shown
  } catch (e) {
    if (run !== state.run) return;
    el.empty();
    el.createDiv({ cls: 'wtl-error', text: `Time log: ${e.message}` });
    return;
  }
  if (run !== state.run) return; // a newer draw is on its way
  const draw = () => {
    el.empty();
    const dim = projectDimension(plugin.settings, state.dim);
    const start = data.thisWeek.clone().subtract((state.weeks - 1) * 7, 'days');
    const blocks = data.blocks.filter(b => !b.start.isBefore(start));
    const choices = dim.group
      ? groupChoices(dim.group, new Set([...plugin.collectVaultTags().keys(), ...data.blocks.flatMap(b => b.tags)]))
      : [];
    const head = el.createDiv({ cls: 'wtl-projects-head' });
    const seg = (items, active, pick) => {
      const s = head.createDiv({ cls: 'wtl-seg' });
      for (const [id, label] of items) {
        s.createEl('button', { text: label, cls: id === active ? 'is-active' : '' }).onclick = () => pick(id);
      }
    };
    seg(HISTORY_RANGES, state.weeks, w => { state.weeks = w; draw(); });
    seg(historyDimensions(plugin.settings).map(d => [d.id, d.label]), dim.id, id => { state.dim = id; draw(); });
    const editTarget = name => new TargetModal(plugin.app, plugin, dim, choices, name, draw).open();
    if (choices.length) head.createEl('button', { text: 'Set a target' }).onclick = () => editTarget(null);
    if (!data.blocks.length && !plugin.calendarSettled()) {
      el.createDiv({ cls: 'wtl-muted', text: 'Waiting for your calendar to load…' });
      return;
    }
    const guessed = sumHours(blocks.filter(b => b.status === 'suggested'));
    el.createDiv({
      cls: 'wtl-muted',
      text: !blocks.length ? 'No task time in these weeks.' : `${fmtHours1(sumHours(blocks))} h since ${start.format('MMM D, YYYY')}`
        + (guessed ? `, ${fmtHours1(guessed)} h of it guessed, not reviewed` : '')
        + (dim.id === 'tag' ? '. A block counts under each of its tags.' : ''),
    });
    if (dim.group && blocks.length && !blocks.some(b => tagValue(b.tags, dim.group))) {
      el.createDiv({ cls: 'wtl-muted', text: dim.group.pattern
        ? 'Nothing here has a project yet. Tag tasks or blocks #project_name, or list other tags in settings under Tag groupings.'
        : `Nothing here has a tag listed under ${dim.label} in settings.` });
    }
    const hoursBy = bs => new Map(buildTree(bs, dim).map(r => [r.key, r.hours]));
    const week = hoursBy(blocks.filter(b => !b.start.isBefore(data.thisWeek)));
    const year = hoursBy(data.blocks);
    const monthAgo = data.thisWeek.clone().subtract(28, 'days');
    const last4 = hoursBy(data.blocks.filter(b => !b.start.isBefore(monthAgo) && b.start.isBefore(data.thisWeek)));
    const targets = (dim.group && (plugin.settings.targets || {})[dim.id]) || {};
    const rows = buildTree(blocks, dim);
    // A project with a target is listed even with no time in these weeks.
    const idle = Object.keys(targets).filter(k => !rows.some(r => r.key === k))
      .map(k => ({ key: k, label: k, hours: 0, n: 0, unconfirmed: 0, children: [] }));
    const firstMuted = rows.findIndex(r => r.muted);
    rows.splice(firstMuted < 0 ? rows.length : firstMuted, 0, ...idle);
    const today = moment().format('YYYY-MM-DD');
    renderTree(el, rows, {
      isOpen: k => state.expanded.has(`${dim.id}|${k}`),
      toggle: k => {
        const key = `${dim.id}|${k}`;
        if (state.expanded.has(key)) state.expanded.delete(key); else state.expanded.add(key);
      },
      tip: (row, text) => row.setAttr('aria-label', text),
      openTask: t => { if (state.onOpenTask) state.onOpenTask(); plugin.openTask(t); },
      color: dim.group ? plugin.colorsFor(data, dim) : null,
      value: r => (week.get(r.key) ? ` · ${fmtHours1(week.get(r.key))} this week` : ''),
      under: (list, r) => {
        if (!dim.group) return;
        if (r.muted) {
          if (!choices.length) return;
          const loose = blocks.filter(b => !tagValue(b.tags, dim.group));
          list.createDiv({ cls: 'wtl-projects-under' })
            .createEl('button', { text: `Sort ${plural(loose.length, 'block')}` }).onclick = () =>
              new SortModal(plugin.app, plugin, dim, choices, loose, again).open();
          return;
        }
        const target = targets[r.key];
        if (!target) return;
        const line = (text, tip, late) => {
          const l = list.createDiv({ cls: 'wtl-projects-under is-target' + (late ? ' is-late' : ''), text });
          l.setAttr('aria-label', `${tip} Click to change the target.`);
          l.onclick = () => editTarget(r.key);
        };
        if (target.weekly) {
          line(paceStatus(week.get(r.key) || 0, last4.get(r.key) || 0, target.weekly),
            'Counts blocks that are over. The average is of the 4 full weeks before this one.');
        }
        if (target.hours) {
          const st = targetStatus(year.get(r.key) || 0, target, today);
          line(st.text, 'Counts the last year, whatever range is shown.', st.late);
        }
      },
    });
  };
  draw();
}

class ProjectsModal extends Modal {
  constructor(app, plugin) {
    super(app);
    this.plugin = plugin;
  }

  onOpen() {
    this.modalEl.addClass('wtl-projects-modal');
    this.titleEl.setText('Time on projects');
    renderProjects(this.contentEl, this.plugin, { weeks: 12, onOpenTask: () => this.close() });
  }

  onClose() {
    this.contentEl.empty();
  }
}

/** Hours a week for a project, and/or hours to reach in all and by when. `name`: the project, or null to pick one. */
class TargetModal extends Modal {
  constructor(app, plugin, dim, choices, name, onDone) {
    super(app);
    Object.assign(this, { plugin, dim, choices, name, onDone });
  }

  onOpen() {
    const el = this.contentEl;
    el.addClass('wtl-track-edit');
    this.titleEl.setText(this.name ? `Target for ${this.name}` : 'Set a target');
    const all = (this.plugin.settings.targets || {})[this.dim.id] || {};
    const field = label => {
      const row = el.createDiv({ cls: 'wtl-track-field' });
      row.createSpan({ text: label });
      return row;
    };
    let sel = null;
    if (!this.name) {
      sel = field(this.dim.label).createEl('select', { cls: 'dropdown' });
      for (const c of this.choices) sel.createEl('option', { text: c.name, value: c.name });
    }
    const picked = () => this.name || sel.value;
    const weekly = field('Hours a week').createEl('input', { type: 'text', attr: { placeholder: 'e.g. 8' } });
    const hours = field('Hours in all (optional)').createEl('input', { type: 'text', attr: { placeholder: 'e.g. 120' } });
    const by = field('By (optional)').createEl('input', { type: 'date' });
    const fill = () => {
      const t = all[picked()];
      weekly.value = t && t.weekly ? String(t.weekly) : '';
      hours.value = t && t.hours ? String(t.hours) : '';
      by.value = (t && t.by) || '';
    };
    fill();
    if (sel) sel.onchange = fill;
    const err = el.createDiv({ cls: 'wtl-error' });
    const btns = el.createDiv({ cls: 'wtl-review-buttons wtl-track-buttons' });
    const save = async target => {
      await this.plugin.setTarget(this.dim.id, picked(), target);
      this.close();
      this.onDone();
    };
    if (this.name && all[this.name]) btns.createEl('button', { cls: 'mod-warning', text: 'Remove' }).onclick = () => save(null);
    btns.createEl('button', { cls: 'mod-cta', text: 'Save' }).onclick = () => {
      const w = parseHours(weekly.value);
      const h = parseHours(hours.value);
      if ((weekly.value.trim() && !w) || (hours.value.trim() && !h)) return err.setText('Type hours as a number, like 8.');
      if (!w && !h) return err.setText('Fill in hours a week, hours in all, or both.');
      if (by.value && !h) return err.setText('A date needs hours in all to go with it.');
      return save({ weekly: w, hours: h, by: by.value || null });
    };
  }

  onClose() {
    this.contentEl.empty();
  }
}

/** Blocks with no project, alike ones on one line: pick a project and they're all labelled. */
class SortModal extends Modal {
  constructor(app, plugin, dim, choices, blocks, onDone) {
    super(app);
    Object.assign(this, { plugin, dim, choices, blocks, onDone });
  }

  onOpen() {
    const el = this.contentEl;
    this.modalEl.addClass('wtl-projects-modal');
    this.titleEl.setText(`Blocks with no ${this.dim.label.toLowerCase()}`);
    el.createDiv({ cls: 'wtl-muted', text: 'Blocks with the same title and label are sorted together. Tasks and tags they already have are kept; a guessed one is confirmed along with your pick.' });
    for (const g of sortGroups(this.blocks)) {
      const row = el.createDiv({ cls: 'wtl-sort-row' });
      const main = row.createDiv({ cls: 'wtl-sort-main' });
      main.createDiv({ text: g.title });
      main.createDiv({
        cls: 'wtl-sort-sub',
        text: [`${fmtHours1(g.hours)} h`, plural(g.blocks.length, 'block'), g.label && `${g.guess ? 'guessed: ' : ''}${g.label}`].filter(Boolean).join(' · '),
      });
      const side = row.createDiv({ cls: 'wtl-sort-side' });
      const ask = () => {
        side.empty();
        row.removeClass('is-done');
        const sel = side.createEl('select', { cls: 'dropdown' });
        sel.createEl('option', { text: `${this.dim.label}…`, value: '' });
        this.choices.forEach((c, i) => sel.createEl('option', { text: c.name, value: String(i) }));
        sel.createEl('option', { text: 'Not task work', value: 'none' });
        sel.onchange = async () => {
          if (!sel.value) return;
          sel.disabled = true;
          const c = sel.value === 'none' ? null : this.choices[Number(sel.value)];
          const undo = await this.plugin.sortBlocks(g.blocks, c && c.tag);
          this.changed = true;
          side.empty();
          row.addClass('is-done');
          side.createSpan({ text: `✓ ${c ? c.name : 'Not task work'}` });
          side.createEl('button', { text: 'Undo' }).onclick = async () => { await undo(); ask(); };
        };
      };
      ask();
    }
  }

  onClose() {
    this.contentEl.empty();
    if (this.changed) this.onDone();
  }
}

/**
 * How a block's labels are filed. Keys follow the calendar event, not its time, so
 * moving a block in the calendar keeps its label and area:
 *   single event      calendar|uid
 *   repeating event   calendar|uid|occurrence date
 *   no uid            calendar|title|start   (can't follow moves)
 * `altKeys` and `legacyPrefix` find labels saved under older keys (see resolveLabel).
 */
function blockKeys(calendarId, ev, startM, occurrence) {
  const startIso = startM.format('YYYY-MM-DDTHH:mm');
  if (!ev.uid) return { key: `${calendarId}|${ev.title}|${startIso}`, altKeys: [], legacyPrefix: null };
  if (occurrence) {
    return { key: `${calendarId}|${ev.uid}|${occurrence}`, altKeys: [], legacyPrefix: `${calendarId}|${ev.uid}|${occurrence}T` };
  }
  const altKeys = [];
  // A single occurrence moved in Google becomes its own event ("<series id>_20260929T…"):
  // look for the label it had as part of the series.
  if (ev.recurringEventId) {
    const m = String(ev.uid).match(/_(\d{4})(\d{2})(\d{2})(?:T\d+Z?)?$/);
    if (m) altKeys.push(`${calendarId}|${ev.recurringEventId}|${m[1]}-${m[2]}-${m[3]}`);
  }
  // Before v0.3 keys ended in the start time; any of those for this uid is this event.
  return { key: `${calendarId}|${ev.uid}`, altKeys, legacyPrefix: `${calendarId}|${ev.uid}|` };
}

// ---------------------------------------------------------------------------
// Tracker: tap an activity to start it (stops whatever was running)

// ---------------------------------------------------------------------------
// aTimeLogger CSV import

/** Small CSV reader: quoted fields, "" escapes, comma/semicolon/tab picked from the header. */
function parseCsv(text) {
  text = text.replace(/^\uFEFF/, '');
  const first = text.split(/\r?\n/, 1)[0] || '';
  const delim = [',', ';', '\t'].sort((a, b) => first.split(b).length - first.split(a).length)[0];
  const rows = [];
  let row = [];
  let cell = '';
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"' && text[i + 1] === '"') { cell += '"'; i++; } else if (ch === '"') quoted = false; else cell += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === delim) { row.push(cell); cell = ''; }
    else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i++;
      row.push(cell); rows.push(row); row = []; cell = '';
    } else cell += ch;
  }
  if (cell || row.length) { row.push(cell); rows.push(row); }
  return rows.map(r => r.map(c => c.trim()));
}

const DATE_FORMATS = [
  'YYYY-MM-DD HH:mm', 'YYYY-MM-DD HH:mm:ss', 'YYYY-MM-DDTHH:mm', 'YYYY-MM-DDTHH:mm:ss', 'YYYY/MM/DD HH:mm',
  'M/D/YY, h:mm A', 'M/D/YYYY, h:mm A', 'M/D/YY h:mm A', 'M/D/YYYY h:mm A', 'M/D/YYYY HH:mm',
  'D.M.YYYY HH:mm', 'DD.MM.YYYY HH:mm', 'D.M.YY HH:mm',
  'MMM D, YYYY h:mm A', 'MMM D, YYYY [at] h:mm A', 'D MMM YYYY HH:mm', 'D MMM YYYY, HH:mm',
];

function parseWhen(str) {
  if (!str) return null;
  const clean = str.replace(/\u202F|\u00A0/g, ' ').trim(); // iOS puts narrow spaces before AM/PM
  const m = moment(clean, DATE_FORMATS, true);
  if (m.isValid()) return m.valueOf();
  const d = Date.parse(clean);
  return Number.isNaN(d) ? null : d;
}

/**
 * aTimeLogger export -> entries. Columns are found by name (activity/type, from/start,
 * to/end, comment/note), so export variants work; rows without two readable times
 * (summary tables, blank lines) are skipped and counted.
 */
function parseATimeLogger(text) {
  const rows = parseCsv(text);
  const out = { entries: [], skipped: 0, read: 0, header: null };
  let cols = null;
  for (const r of rows) {
    // A blank line ends the data (exports can append a summary table after one).
    if (!r.some(c => c)) { if (out.read) cols = null; continue; }
    const low = r.map(c => c.toLowerCase());
    const find = re => low.findIndex(c => re.test(c));
    const act = find(/activity|type|category/);
    const from = find(/^(from|start)/);
    const to = find(/^(to|end|till|until|finish)/);
    if (act >= 0 && from >= 0 && to >= 0) {
      cols = { act, from, to, note: find(/comment|note/) };
      out.header = r;
      continue;
    }
    if (!cols) continue;
    out.read++;
    const start = parseWhen(r[cols.from]);
    const end = parseWhen(r[cols.to]);
    const activity = (r[cols.act] || '').trim();
    if (!activity || start == null || end == null || end <= start) { out.skipped++; continue; }
    out.entries.push({ activity, start, end, note: cols.note >= 0 ? r[cols.note] || '' : '' });
  }
  return out;
}

/** "Eating: Meals" -> { name: 'Eating', area: 'Meals' } *//** "Eating: Meals" -> { name: 'Eating', area: 'Meals' } */
function parseActivities(text) {
  const out = [];
  for (const line of (text || '').split('\n')) {
    const i = line.indexOf(':');
    const name = (i < 0 ? line : line.slice(0, i)).trim();
    if (!name || out.some(a => a.name.toLowerCase() === name.toLowerCase())) continue;
    out.push({ name, area: i < 0 ? '' : line.slice(i + 1).trim() });
  }
  return out;
}

function fmtDuration(ms) {
  const m = Math.max(0, Math.floor(ms / 60000));
  return m >= 60 ? `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, '0')}m` : `${m}m`;
}

function fmtClock(ms) {
  const t = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(t / 3600);
  const m = Math.floor((t % 3600) / 60);
  const sec = t % 60;
  return `${h}:${String(m).padStart(2, '0')}:${String(sec).padStart(2, '0')}`;
}

/**
 * The tracker panel (sidebar view and "show: tracker" blocks). `owner` is a
 * Component, so the live timer stops when the panel goes away.
 */
function renderTracker(el, plugin, owner) {
  el.empty();
  el.addClass('wtl-tracker');
  const acts = plugin.activities();
  const color = plugin.colorsFor({ blocks: [] }, findDimension(plugin.settings, 'area'));
  const areaOf = name => (acts.find(a => a.name === name) || {}).area;
  const dot = (parent, activity) => {
    const d = parent.createSpan({ cls: 'wtl-swatch' });
    const area = areaOf(activity);
    paint(d, color, area && hasColor(color, area) ? area : '~other');
  };

  // Now running
  const run = plugin.running();
  const now = el.createDiv({ cls: 'wtl-tracker-now' + (run ? ' is-running' : '') });
  if (run) {
    const left = now.createDiv({ cls: 'wtl-tracker-now-main' });
    const name = left.createDiv({ cls: 'wtl-tracker-now-name' });
    dot(name, run.activity);
    name.createSpan({ text: run.activity });
    left.createDiv({ cls: 'wtl-muted', text: `since ${moment(run.start).format('h:mma')}` });
    const clock = now.createDiv({ cls: 'wtl-tracker-clock', text: fmtClock(Date.now() - run.start) });
    owner.registerInterval(window.setInterval(() => clock.setText(fmtClock(Date.now() - run.start)), 1000));
    const stop = now.createEl('button', { cls: 'mod-warning wtl-tracker-stop', text: 'Stop' });
    stop.onclick = () => plugin.stopActivity();
  } else {
    now.createDiv({ cls: 'wtl-muted', text: 'Not tracking. Tap an activity to start.' });
  }

  // Activity buttons: tapping another one switches
  const grid = el.createDiv({ cls: 'wtl-tracker-grid' });
  for (const a of acts) {
    const b = grid.createEl('button', { cls: 'wtl-tracker-act' + (run && run.activity === a.name ? ' is-active' : '') });
    dot(b, a.name);
    b.createSpan({ text: a.name });
    b.onclick = () => plugin.startActivity(a.name);
  }
  if (!acts.length) grid.createDiv({ cls: 'wtl-muted', text: 'Add activities in settings (e.g. "Eating: Meals").' });

  // Today
  const today = moment().startOf('day').valueOf();
  const entries = plugin.settings.tracked.filter(e => (e.end || Date.now()) > today).sort((x, y) => y.start - x.start);
  const head = el.createDiv({ cls: 'wtl-tracker-head' });
  head.createSpan({ cls: 'wtl-tracker-title', text: 'Today' });
  const add = head.createEl('button', { cls: 'wtl-tracker-add', text: '+ Add past entry' });
  add.onclick = () => new TrackEntryModal(plugin.app, plugin, null).open();

  const totals = new Map();
  for (const e of entries) bump(totals, e.activity, (e.end || Date.now()) - Math.max(e.start, today));
  if (totals.size) {
    const t = el.createDiv({ cls: 'wtl-tracker-totals' });
    for (const [act, ms] of [...totals].sort((x, y) => y[1] - x[1])) {
      const it = t.createSpan({ cls: 'wtl-legend-item' });
      dot(it, act);
      it.createSpan({ text: act });
      it.createSpan({ cls: 'wtl-legend-value', text: fmtDuration(ms) });
    }
  }
  const list = el.createDiv({ cls: 'wtl-tracker-list' });
  if (!entries.length) list.createDiv({ cls: 'wtl-muted', text: 'Nothing tracked yet today.' });
  for (const e of entries) {
    const row = list.createDiv({ cls: 'wtl-tracker-row' + (e.end ? '' : ' is-running') });
    row.createSpan({ cls: 'wtl-agenda-time', text: `${moment(e.start).format('h:mm')}–${e.end ? moment(e.end).format('h:mma') : 'now'}` });
    const n = row.createSpan({ cls: 'wtl-tracker-row-name' });
    dot(n, e.activity);
    n.createSpan({ text: e.activity });
    row.createSpan({ cls: 'wtl-agenda-hours', text: fmtDuration((e.end || Date.now()) - e.start) });
    row.setAttr('aria-label', 'Edit');
    row.onclick = () => new TrackEntryModal(plugin.app, plugin, e).open();
  }
}

/** Add or fix a tracked entry: activity, start, end (empty end = still running). */
class TrackEntryModal extends Modal {
  constructor(app, plugin, entry) {
    super(app);
    this.plugin = plugin;
    this.entry = entry;
  }

  onOpen() {
    const el = this.contentEl;
    el.addClass('wtl-track-edit');
    el.createEl('h3', { text: this.entry ? 'Edit entry' : 'Add past entry' });
    const acts = this.plugin.activities();
    const e = this.entry || { activity: (acts[0] || {}).name, start: Date.now() - 30 * 60000, end: Date.now() };
    const field = label => {
      const row = el.createDiv({ cls: 'wtl-track-field' });
      row.createSpan({ text: label });
      return row;
    };
    const sel = field('Activity').createEl('select', { cls: 'dropdown' });
    for (const a of acts) sel.createEl('option', { text: a.name, value: a.name });
    if (e.activity && !acts.some(a => a.name === e.activity)) sel.createEl('option', { text: e.activity, value: e.activity });
    sel.value = e.activity;
    const fmt = ms => moment(ms).format('YYYY-MM-DDTHH:mm');
    const start = field('Start').createEl('input', { type: 'datetime-local', value: fmt(e.start) });
    const end = field('End').createEl('input', { type: 'datetime-local', value: e.end ? fmt(e.end) : '' });
    if (this.entry && !this.entry.end) el.createDiv({ cls: 'wtl-muted', text: 'Running: leave End empty to keep it going.' });
    const err = el.createDiv({ cls: 'wtl-error' });

    const btns = el.createDiv({ cls: 'wtl-review-buttons wtl-track-buttons' });
    if (this.entry) {
      btns.createEl('button', { cls: 'mod-warning', text: 'Delete' }).onclick = async () => {
        await this.plugin.saveTracked(this.entry, null);
        this.close();
      };
    }
    btns.createEl('button', { cls: 'mod-cta', text: 'Save' }).onclick = async () => {
      const s0 = moment(start.value, 'YYYY-MM-DDTHH:mm');
      const e0 = end.value ? moment(end.value, 'YYYY-MM-DDTHH:mm') : null;
      if (!s0.isValid()) return err.setText('Start time is missing.');
      if (e0 && !e0.isAfter(s0)) return err.setText('End has to be after start.');
      if (!e0 && this.entry && this.entry.end) return err.setText('End time is missing.');
      if (!e0 && !this.entry) return err.setText('End time is missing.');
      await this.plugin.saveTracked(this.entry, { activity: sel.value, start: s0.valueOf(), end: e0 ? e0.valueOf() : null });
      this.close();
    };
  }

  onClose() {
    this.contentEl.empty();
  }
}

class TrackerView extends ItemView {
  constructor(leaf, plugin) {
    super(leaf);
    this.plugin = plugin;
  }

  getViewType() { return TRACKER_VIEW; }
  getDisplayText() { return 'Tracker'; }
  getIcon() { return 'timer'; }

  async onOpen() {
    this.draw();
  }

  draw() {
    // A fresh child per draw, so the old live timer stops.
    if (this.panel) this.removeChild(this.panel);
    this.panel = this.addChild(new MarkdownRenderChild(this.contentEl));
    renderTracker(this.contentEl, this.plugin, this.panel);
  }
}

/**
 * How many of Full Calendar's cached events (from its API's getEvents) are a second
 * copy of another: same calendar, same id from the calendar it came from.
 */
function duplicateEvents(events) {
  const seen = new Set();
  let n = 0;
  for (const r of events) {
    const ev = (r.rawEvent && r.rawEvent.event) || {};
    if (!ev.uid) continue;
    const k = `${r.calendarId}|${ev.uid}`;
    if (seen.has(k)) n++;
    else seen.add(k);
  }
  return n;
}

// ---------------------------------------------------------------------------
// Coming up: open tasks by the day they're planned for, a few weeks ahead, with
// the time logged and booked for each. One short line per task; the details are
// in each line's tooltip.

const UPCOMING_SECTIONS = [
  ['plan', 'Needs a plan'],
  ['late', 'Late'],
  ['today', 'Today'],
  ['tomorrow', 'Tomorrow'],
  ['week', 'This week'],
  ['meetings', 'Before meetings'],
  ['next', 'Next week'],
  ['later', 'Later'],
  ['undated', 'Not scheduled'],
];
const LATER_SHOWN = 8; // "Later" lists this many, then "N more"
const PLAN_DAYS = 14;  // deadlines this close need time booked

/**
 * Whether a task should have time put in and has none: no hours logged or booked.
 * `rule` 'dated': anything planned (⏳ or 📅) for the next two weeks, or overdue.
 * 'due': only 📅 deadlines then. Telling a task "no plan needed" (`quiet`, by task
 * key, or #noplan on its line) turns this off for it for good.
 */
function needsPlan(it, today, quiet, rule = 'dated') {
  const t = it.task;
  const h = it.hours || {};
  if (t.noPlan || quiet[t.key]) return false;
  const soon = moment(today).add(PLAN_DAYS, 'days').format('YYYY-MM-DD');
  // With an estimate: time done and booked before its deadline doesn't cover it.
  if (it.estimate) return !!it.short && ((!!t.due && t.due <= soon) || (!!it.date && it.date <= soon));
  // Hours already in it, done or ahead: you're on it.
  if (h.booked || h.logged) return false;
  if (t.due && t.due <= soon) return true;
  return rule !== 'due' && !!it.date && it.date <= soon;
}

/**
 * An estimate for a task from what finished tasks like it took. `pool`: [{ desc, tags,
 * hours, words }] from `actuals`. Alike means similar wording (a shared tag adds to
 * it, but alone isn't enough). { hours, from: the closest ones } or null.
 */
function suggestEstimate(t, pool) {
  const words = uniqTokens(t.desc);
  if (!words.length) return null;
  const tags = new Set((t.tags || []).map(x => x.toLowerCase()));
  const like = [];
  for (const a of pool) {
    let score = similarity(words, a.words);
    if (!score) continue;
    if (a.tags.some(x => tags.has(x.toLowerCase()))) score += 0.2;
    if (score >= 0.5) like.push({ desc: a.desc, hours: a.hours, score });
  }
  if (!like.length) return null;
  const from = like.sort((x, y) => y.score - x.score).slice(0, 5);
  const hs = from.map(x => x.hours).sort((x, y) => x - y);
  const mid = hs.length % 2 ? hs[(hs.length - 1) / 2] : (hs[hs.length / 2 - 1] + hs[hs.length / 2]) / 2;
  return { hours: Math.max(0.5, Math.round(mid * 2) / 2), from };
}

/** The day work on a task has to be done by: 📅 due, else ⏳ scheduled. */
function deadlineOf(t) {
  return t.due || t.scheduled || null;
}

/** Hours from what you type: "6", "1.5", "6h", "90m", "1h30". Null if it isn't a length. */
function parseHours(text) {
  const s = String(text || '').trim().toLowerCase().replace(',', '.');
  if (!s) return null;
  let m = s.match(/^(\d+(?:\.\d+)?)\s*(?:h(?:\s*(\d+)\s*m?)?)?$/);
  if (m) return Number(m[1]) + (m[2] ? Number(m[2]) / 60 : 0) || null;
  m = s.match(/^(\d+)\s*m(?:in)?$/);
  return m ? Number(m[1]) / 60 || null : null;
}

/** The day a task is planned for: ⏳ scheduled, else 📅 due. */
function taskDate(t) {
  return t.scheduled || t.due || null;
}

/** Which section a date goes in. `weekStart`: the first day of this week (ISO). */
function bucketOf(date, today, weekStart) {
  if (!date) return 'undated';
  if (date < today) return 'late';
  if (date === today) return 'today';
  if (date === moment(today).add(1, 'day').format('YYYY-MM-DD')) return 'tomorrow';
  if (date < moment(weekStart).add(7, 'days').format('YYYY-MM-DD')) return 'week';
  if (date < moment(weekStart).add(14, 'days').format('YYYY-MM-DD')) return 'next';
  return 'later';
}

/**
 * Hours per task key from blocks matched to tasks: `logged` (already happened;
 * `unreviewed` is the part that's only suggested) and `booked` (still ahead, up to
 * the end of the task's deadline day, or any time ahead for late and undated tasks).
 * `past` and `ahead` list the blocks behind each, so the numbers can be traced;
 * `after` the ones booked past the deadline, which don't count. A block with several
 * tasks splits its hours between them, as in the Task view.
 */
function taskHours(blocks, dateOf, today, now) {
  const out = new Map();
  for (const b of blocks) {
    if (!b.tasks || !b.tasks.length || !b.hours) continue;
    const share = b.hours / b.tasks.length;
    for (const t of b.tasks) {
      if (!out.has(t.key)) out.set(t.key, { logged: 0, unreviewed: 0, booked: 0, past: [], ahead: [], after: [] });
      const h = out.get(t.key);
      const entry = { key: b.key, title: b.title, start: b.start, hours: share, confirmed: b.status === 'confirmed' };
      if (b.end.valueOf() <= now) {
        h.logged += share;
        if (!entry.confirmed) h.unreviewed += share;
        h.past.push(entry);
      } else {
        const d = dateOf(t.key);
        if (!d || d < today || b.date <= d) {
          h.booked += share;
          h.ahead.push(entry);
        } else {
          h.after.push(entry);
        }
      }
    }
  }
  return out;
}

/** Short "when" for a line: "3d late", "Tue", "Tue 10", "Nov 12". The section says the rest. */
function whenLabel(it, today) {
  const d = moment(it.date);
  switch (it.bucket) {
    case 'late': {
      const n = moment(today).diff(d, 'days');
      return n === 1 ? 'yesterday' : `${n}d late`;
    }
    case 'week': return d.format('ddd');
    case 'next': return d.format('ddd D');
    case 'later': return d.format('MMM D');
    default: return '';
  }
}

/** A task line moved to `iso` ('' removes the date): its ⏳ date, or 📅 when that's the only one. */
function withDate(line, iso) {
  const field = /⏳/u.test(line) || !/📅/u.test(line) ? '⏳' : '📅';
  const re = new RegExp(`\\s*${field}\\uFE0F?\\s*\\d{4}-\\d{2}-\\d{2}`, 'u');
  if (re.test(line)) return line.replace(re, iso ? ` ${field} ${iso}` : '');
  if (!iso) return line;
  const stamp = ` ⏳ ${iso}`;
  const block = line.match(/\s\^[\w-]+\s*$/);
  return block ? line.slice(0, block.index) + stamp + block[0] : line.replace(/\s*$/, '') + stamp;
}

/** Where a task's line is now: where it was read, else the one line that still reads the same. */
function lineOf(lines, task) {
  if (lines[task.line] === task.raw) return task.line;
  const i = lines.indexOf(task.raw);
  return i >= 0 && lines.indexOf(task.raw, i + 1) < 0 ? i : -1;
}

/** A task with a time on its day (given in Full Calendar) as a block: { start, end, hours }, or null. */
function taskBlock(t) {
  const date = t.scheduled || t.due;
  if (!t.time || !t.time.start || !date) return null;
  const start = moment(`${date} ${t.time.start}`, 'YYYY-MM-DD HH:mm');
  let end = t.time.end ? moment(`${date} ${t.time.end}`, 'YYYY-MM-DD HH:mm') : start.clone().add(1, 'hour');
  if (!end.isAfter(start)) end = end.add(1, 'day');
  return { start, end, hours: (end - start) / 36e5 };
}

/**
 * The spot on a Full Calendar view under (x, y): { date, time, event } for a time
 * slot in the week or day grid ("HH:mm"; `event`: the title of the event under the
 * cursor, if any), { date, time: null } for a day (the all-day row, month view), or
 * null when it isn't over a calendar.
 */
function calendarSpotAt(x, y) {
  const els = document.elementsFromPoint(x, y).filter(el => el.matches);
  if (!els.some(el => el.closest('.fc'))) return null;
  const col = els.find(el => el.matches('.fc-timegrid-col[data-date]'));
  const lane = els.find(el => el.matches('.fc-timegrid-slot-lane[data-time]'));
  if (col && lane) {
    const ev = els.find(el => el.matches('.fc-event'));
    const title = ev && (ev.querySelector('.fc-event-title') || ev);
    return { date: col.dataset.date.slice(0, 10), time: lane.dataset.time.slice(0, 5), event: title ? title.textContent.trim() : null };
  }
  const day = els.find(el => el.matches('.fc-daygrid-day[data-date], .fc-timegrid-col[data-date]'));
  return day ? { date: day.dataset.date.slice(0, 10), time: null } : null;
}

/** The event element of a task this plugin added to Full Calendar, under `target`, or null. */
function extraEl(target) {
  return target && target.closest ? target.closest('.wtl-fc-task') : null;
}

/** What a Coming up panel remembers between redraws. */
function upcomingState() {
  return { folded: new Set(['undated']), day: null, more: false, open: new Set(), details: new Set() };
}

/**
 * The panel: a grid of the weeks ahead (each day shaded by how many tasks are
 * planned for it; click one to list just its tasks), then one line per task.
 */
function renderUpcoming(el, plugin, data, state, { redraw, refresh = null }) {
  const root = el.createDiv({ cls: 'wtl-up' });
  const head = root.createDiv({ cls: 'wtl-up-head' });
  head.createSpan({ cls: 'wtl-up-title', text: 'Coming up' });
  if (data.error) {
    root.createDiv({ cls: 'wtl-error', text: data.error });
    return;
  }
  const count = (...ids) => data.items.filter(i => ids.includes(i.bucket)).length;
  const summary = head.createSpan({ cls: 'wtl-up-summary' });
  const unplanned = data.items.filter(i => i.unplanned).length;
  const bits = [[unplanned, unplanned === 1 ? 'needs a plan' : 'need a plan', 'is-late'], [count('late'), 'late', 'is-late'],
    [count('today'), 'today', ''], [count('tomorrow', 'week'), 'this week', '']]
    .filter(([n]) => n);
  bits.forEach(([n, label, cls], i) => {
    if (i) summary.appendText(' · ');
    summary.createSpan({ cls, text: `${n} ${label}` });
  });
  const projects = head.createEl('button', { cls: 'wtl-up-projects', text: 'Projects' });
  projects.setAttr('aria-label', 'Time on each project, targets, and blocks with no project');
  projects.onclick = () => new ProjectsModal(plugin.app, plugin).open();
  if (refresh) {
    const b = head.createSpan({ cls: 'clickable-icon wtl-up-refresh', attr: { 'aria-label': 'Refresh' } });
    setIcon(b, 'refresh-cw');
    b.onclick = refresh;
  }

  renderHorizon(root, data, state, redraw);
  if (data.calendarError) root.createDiv({ cls: 'wtl-up-note', text: `Hours not shown: ${data.calendarError}` });
  if (state.day) {
    const f = root.createDiv({ cls: 'wtl-up-note' });
    f.appendText(`Only ${moment(state.day).format('ddd MMM D')} · `);
    const all = f.createEl('a', { text: 'show all' });
    all.onclick = () => { state.day = null; redraw(); };
  }

  for (const [id, title] of UPCOMING_SECTIONS) {
    if (id === 'meetings') {
      if (!state.day) renderMeetingActions(root, plugin, data, state, redraw);
      continue;
    }
    let items = data.items.filter(i => (id === 'plan' ? i.unplanned : i.bucket === id));
    if (state.day) items = items.filter(i => i.date === state.day);
    if (!items.length) continue;
    const list = upSection(root, state, id, title, items.length, redraw);
    if (!list) continue;
    const shown = id === 'later' && !state.more ? items.slice(0, LATER_SHOWN) : items;
    for (const it of shown) upcomingRow(list, plugin, it, data, { section: id, state, redraw });
    if (shown.length < items.length) {
      const more = list.createDiv({ cls: 'wtl-up-more', text: `${items.length - shown.length} more` });
      more.onclick = () => { state.more = true; redraw(); };
    }
  }
  if (!data.items.length) root.createDiv({ cls: 'wtl-muted', text: 'No open tasks.' });
}

/** A foldable section heading; returns the list under it, or null while it's folded. */
function upSection(root, state, id, title, n, redraw) {
  const folded = state.folded.has(id);
  const h = root.createDiv({ cls: `wtl-up-section is-${id}` });
  h.createSpan({ cls: 'wtl-up-caret', text: folded ? '▸' : '▾' });
  h.createSpan({ text: title });
  h.createSpan({ cls: 'wtl-up-count', text: String(n) });
  h.onclick = () => {
    if (folded) state.folded.delete(id); else state.folded.add(id);
    redraw();
  };
  return folded ? null : root.createDiv({ cls: `wtl-up-list is-${id}` });
}

/** The weeks ahead, a row each: one cell per day, shaded by how many tasks are planned for it. */
function renderHorizon(root, data, state, redraw) {
  const byDay = new Map();
  for (const it of data.items) {
    if (!it.date) continue;
    if (!byDay.has(it.date)) byDay.set(it.date, []);
    byDay.get(it.date).push(it.task.desc);
  }
  let max = 1;
  for (const [d, names] of byDay) if (d >= data.weekStart && d < data.horizon) max = Math.max(max, names.length);

  const grid = root.createDiv({ cls: 'wtl-up-grid' });
  const start = moment(data.weekStart);
  grid.createDiv();
  for (let i = 0; i < 7; i++) grid.createDiv({ cls: 'wtl-up-wd', text: start.clone().add(i, 'days').format('dd') });
  for (const w = start.clone(); w.format('YYYY-MM-DD') < data.horizon; w.add(7, 'days')) {
    const days = [...Array(7)].map((_, i) => w.clone().add(i, 'days'));
    const first = days.find(d => d.date() === 1);
    grid.createDiv({ cls: 'wtl-up-month', text: w.isSame(start, 'day') ? (first || w).format('MMM') : first ? first.format('MMM') : '' });
    for (const d of days) {
      const iso = d.format('YYYY-MM-DD');
      const names = byDay.get(iso) || [];
      const cell = grid.createDiv({ cls: 'wtl-up-cell', text: String(d.date()) });
      if (iso < data.today) cell.addClass('is-past');
      if (iso === data.today) cell.addClass('is-today');
      if (iso === state.day) cell.addClass('is-picked');
      if (names.length) {
        const n = names.length / max;
        cell.addClass(iso < data.today ? 'is-late' : 'has-tasks');
        if (n > 0.6) cell.addClass('is-busy');
        cell.style.setProperty('--wtl-up-n', String(0.25 + 0.75 * n));
        cell.onclick = () => { state.day = state.day === iso ? null : iso; redraw(); };
      }
      const list = names.slice(0, 8).join('\n') + (names.length > 8 ? '\n…' : '');
      cell.setAttr('aria-label', `${d.format('ddd MMM D')}: ${names.length ? `${plural(names.length, 'task')}\n${list}` : 'nothing planned'}`);
    }
  }
}

/** How many lines a list item takes up from line `i`: its own, and those indented under it. */
function itemLength(lines, i) {
  const indent = l => l.match(/^\s*/)[0].replace(/\t/g, '    ').length;
  const own = indent(lines[i]);
  let end = i + 1;
  for (let j = end; j < lines.length; j++) {
    if (!lines[j].trim()) continue; // a blank line belongs only if more of the item follows
    if (indent(lines[j]) <= own) break;
    end = j + 1;
  }
  return end - i;
}

/** Asks before deleting a task. `under`: the lines indented under it, which go too. */
class DeleteTaskModal extends Modal {
  constructor(app, task, under, onDelete) {
    super(app);
    Object.assign(this, { task, under, onDelete });
  }

  onOpen() {
    const el = this.contentEl;
    this.titleEl.setText('Delete this task?');
    el.createEl('p', { text: `"${this.task.desc}" will be removed from ${this.task.path.replace(/\.md$/, '')}.` });
    const under = this.under.filter(l => l.trim());
    if (under.length) {
      el.createEl('p', { text: `So will the ${plural(under.length, 'line')} indented under it:` });
      el.createEl('pre', { cls: 'wtl-delete-under', text: under.slice(0, 8).join('\n') + (under.length > 8 ? `\n… and ${under.length - 8} more` : '') });
    }
    el.createEl('p', { cls: 'wtl-muted', text: 'Your calendar isn\'t touched: blocks booked for it stay there, and blocks you\'ve labelled with it keep that label.' });
    const btns = el.createDiv({ cls: 'wtl-review-buttons wtl-track-buttons' });
    btns.createEl('button', { text: 'Cancel' }).onclick = () => this.close();
    btns.createEl('button', { cls: 'mod-warning', text: 'Delete' }).onclick = () => { this.close(); this.onDelete(); };
  }

  onClose() {
    this.contentEl.empty();
  }
}

/** Days a task can be moved to (and deleting it), as a menu at the mouse. */
function moveMenu(plugin, it, data, e) {
  const t = it.task;
  const menu = new Menu();
  const today = moment().startOf('day');
  const day = (label, d) => menu.addItem(i => i
    .setTitle(`${label} · ${d.format('ddd MMM D')}`)
    .onClick(() => plugin.setTaskDate(t, d.format('YYYY-MM-DD'))));
  if (it.bucket !== 'today') day('Today', today.clone());
  if (it.bucket !== 'tomorrow') day('Tomorrow', today.clone().add(1, 'day'));
  day('In 3 days', today.clone().add(3, 'days'));
  day('Next week', moment(data.weekStart).add(7, 'days'));
  day('In 2 weeks', today.clone().add(14, 'days'));
  day('In a month', today.clone().add(1, 'month'));
  if (it.date) {
    menu.addSeparator();
    menu.addItem(i => i.setTitle('Remove date').onClick(() => plugin.setTaskDate(t, '')));
  }
  menu.addSeparator();
  menu.addItem(i => i.setTitle('Delete task…').setIcon('trash-2').onClick(() => plugin.deleteTask(t)));
  menu.showAtMouseEvent(e);
}

/**
 * One task. Click it for its details and blocks (and a button to open its note).
 * `section`: where it's listed (a task can be in Needs a plan and in its day's section).
 */
function upcomingRow(list, plugin, it, data, { section, state, redraw }) {
  const t = it.task;
  const h = it.hours;
  const detailKey = `${section}|${t.key}`;
  const open = state.details.has(detailKey);
  const row = list.createDiv({ cls: 'wtl-up-row' + (open ? ' is-open' : '') });
  // Drag it onto Full Calendar: a time books a block for it (or, onto a block you
  // already have, uses that one); a day moves it there.
  row.draggable = true;
  row.ondragstart = e => {
    e.dataTransfer.setData('text/plain', t.desc);
    e.dataTransfer.effectAllowed = 'copyMove';
    plugin.dragging = it;
  };
  row.ondragend = () => plugin.endDrag();
  const cb = row.createEl('input', { type: 'checkbox', cls: 'task-list-item-checkbox' });
  cb.onclick = e => { e.stopPropagation(); plugin.completeTask(t); };
  // The first tag with a colour, as a dot; the tags themselves are in the details.
  const dot = row.createSpan({ cls: 'wtl-up-dot' });
  const color = t.tags.map(tg => plugin.tagColor(tg)).find(Boolean);
  if (color) dot.style.background = color;

  const text = row.createSpan({ cls: 'wtl-up-text', text: t.desc });
  text.setAttr('aria-label', `${t.desc}\nDrag onto the calendar to book time · click for details · double-click to edit`);
  // A click waits a moment, so a double-click (the Tasks edit dialog) doesn't also open the details.
  let clickTimer = null;
  text.onclick = () => {
    window.clearTimeout(clickTimer);
    clickTimer = window.setTimeout(() => {
      if (open) state.details.delete(detailKey); else state.details.add(detailKey);
      redraw();
    }, 250);
  };
  text.ondblclick = e => {
    window.clearTimeout(clickTimer);
    e.preventDefault();
    plugin.editTaskInModal(t);
  };

  if (it.estimate) {
    // Done and booked before the deadline, against what it needs: "3/6h", and "short 1h" in red.
    const done = (h && h.logged) || 0;
    const booked = (h && h.booked) || 0;
    const by = it.deadline ? ` by ${moment(it.deadline).format('ddd MMM D')}` : '';
    const hrs = row.createSpan({ cls: 'wtl-up-hours' });
    hrs.createSpan({ text: `${fmtHours1(done + booked)}/${fmtHours1(it.estimate)}h` }).setAttr('aria-label',
      `Needs ${fmtHours1(it.estimate)}h: ${fmtHours1(done)}h done + ${fmtHours1(booked)}h booked${by}.\nClick the task to see the blocks.`);
    if (it.short) hrs.createSpan({ cls: 'wtl-up-short', text: `short ${fmtHours1(it.short)}h` });
  } else if (it.suggest && !(h && (h.logged || h.booked))) {
    row.createSpan({ cls: 'wtl-up-hours wtl-up-suggest', text: `~${fmtHours1(it.suggest.hours)}h?` }).setAttr('aria-label',
      `Similar tasks took about ${fmtHours1(it.suggest.hours)}h: ${it.suggest.from.slice(0, 3).map(x => `${x.desc} (${fmtHours1(x.hours)}h)`).join(', ')}.\n` +
      'Click the task to use it as its estimate.');
  } else if (h && (h.logged || h.booked)) {
    const hrs = row.createSpan({ cls: 'wtl-up-hours' });
    const n = bs => plural((bs || []).length, 'calendar block');
    if (h.logged) {
      hrs.createSpan({ text: `${fmtHours1(h.logged)}h` }).setAttr('aria-label',
        `${fmtHours1(h.logged)}h logged: ${n(h.past)} in the last weeks matched to this task` +
        `${h.unreviewed ? ` (${fmtHours1(h.unreviewed)}h of it guessed, not reviewed)` : ''}.\nDouble-click the task to see which.`);
    }
    if (h.booked) {
      hrs.createSpan({ cls: 'wtl-up-booked', text: `${h.logged ? '+' : ''}${fmtHours1(h.booked)}h` }).setAttr('aria-label',
        `${fmtHours1(h.booked)}h booked: ${n(h.ahead)} coming up for this task.\nDouble-click the task to see which.`);
    }
  }
  let when = whenLabel(it, data.today);
  if (t.scheduled && t.due && t.due !== t.scheduled) when = [when, `due ${moment(t.due).format('MMM D')}`].filter(Boolean).join(' · ');
  if (when) row.createSpan({ cls: 'wtl-up-when' + (t.due && (!t.scheduled || t.due !== t.scheduled) ? ' is-due' : ''), text: when });

  // Schedule it in Full Calendar. Always shown (and red) while it needs a plan.
  const plan = row.createSpan({ cls: 'clickable-icon wtl-up-plan', attr: { 'aria-label': 'Schedule it in Full Calendar' } });
  setIcon(plan, 'calendar-plus');
  if (it.unplanned) {
    plan.addClass('is-unplanned');
    plan.setAttr('aria-label', it.short ? `Short ${fmtHours1(it.short)}h before it's due: book more in Full Calendar`
      : 'Nothing booked for this yet: schedule it in Full Calendar');
  }
  plan.onclick = e => { e.stopPropagation(); plugin.scheduleInCalendar(it); };
  if (section === 'plan') {
    const mute = row.createSpan({ cls: 'clickable-icon wtl-up-mute', attr: { 'aria-label': 'Small: no plan needed' } });
    setIcon(mute, 'bell-off');
    mute.onclick = e => { e.stopPropagation(); plugin.setNoPlanNeeded(t, true); };
  }

  const push = row.createSpan({ cls: 'clickable-icon wtl-up-push', attr: { 'aria-label': 'Move to another day' } });
  setIcon(push, 'chevrons-right');
  push.onclick = e => { e.stopPropagation(); moveMenu(plugin, it, data, e); };

  if (open) taskDetails(list, plugin, it, data, state);
}

/** A task's details, under its line: dates, tags, time logged and booked, where it lives, and actions. */
function taskDetails(list, plugin, it, data, state) {
  const t = it.task;
  const h = it.hours || {};
  const box = list.createDiv({ cls: 'wtl-up-details' });
  box.createDiv({ cls: 'wtl-up-details-title', text: t.desc });
  const line = (label, value) => {
    const r = box.createDiv({ cls: 'wtl-up-details-line' });
    r.createSpan({ cls: 'wtl-up-details-label', text: label });
    return r.createSpan({ text: value || '' });
  };
  const fmt = d => moment(d).format('ddd MMM D');
  const away = d => {
    const n = moment(d).diff(moment(data.today), 'days');
    return n === 0 ? 'today' : n === 1 ? 'tomorrow' : n === -1 ? 'yesterday' : n > 0 ? `in ${n} days` : `${-n} days ago`;
  };
  if (t.scheduled) line('Scheduled', `${fmt(t.scheduled)} (${away(t.scheduled)})`);
  if (t.due) line('Due', `${fmt(t.due)} (${away(t.due)})`).addClass('wtl-up-details-due');
  if (!t.scheduled && !t.due) line('Date', 'not scheduled');
  if (t.tags.length) {
    const tags = line('Tags');
    for (const tg of t.tags) {
      const c = tags.createSpan({ cls: 'wtl-up-details-tag', text: `#${tg}` });
      const col = plugin.tagColor(tg);
      if (col) c.style.borderColor = col;
    }
  }
  // Every number comes from calendar blocks matched to this task: list them, and say
  // which matches you confirmed (in the weekly log's review) and which are guesses.
  const blockList = (bs, newestFirst) => {
    const sorted = bs.slice().sort((a, b) => (newestFirst ? b.start - a.start : a.start - b.start));
    for (const b of sorted.slice(0, 6)) {
      const r = box.createDiv({ cls: 'wtl-up-details-block' });
      const label = r.createSpan({ cls: 'wtl-up-details-blocklink', text: `${b.start.format('ddd MMM D, H:mm')} · ${b.title} · ${fmtSpan(b.hours)}` });
      label.setAttr('aria-label', 'Show it in Full Calendar');
      label.onclick = e => { e.stopPropagation(); plugin.showInCalendar(b.start, b.key ? b.title : t.desc); };
      if (!b.confirmed) {
        r.createSpan({ cls: 'wtl-up-details-guess', text: ' · guess' })
          .setAttr('aria-label', 'Matched by its title or tags; you haven\'t confirmed it. ✕ if it\'s wrong.');
      }
      if (b.key) { // not the task's own time, which lives on its line
        const x = r.createSpan({ cls: 'clickable-icon wtl-up-details-remove', attr: { 'aria-label': 'Not for this task' } });
        setIcon(x, 'x');
        x.onclick = async e => {
          e.stopPropagation();
          await plugin.notForTask(b.key, t);
          new Notice(`"${b.title}" (${b.start.format('ddd MMM D')}) no longer counts for "${t.desc}".`);
        };
      }
    }
    if (sorted.length > 6) box.createDiv({ cls: 'wtl-up-details-block', text: `and ${sorted.length - 6} more` });
  };
  const weeks = plugin.settings.upcomingLookback ?? DEFAULTS.upcomingLookback;
  line('Logged', h.logged
    ? `${fmtHours1(h.logged)}h from ${plural((h.past || []).length, 'calendar block')} in the last ${plural(weeks, 'week')}` +
      `${h.unreviewed ? ` (${fmtHours1(h.unreviewed)}h guessed)` : ''}`
    : `none in the last ${plural(weeks, 'week')}`);
  blockList(h.past || [], true);
  const by = it.deadline && it.deadline >= data.today ? ` before ${fmt(it.deadline)}` : '';
  const booked = line('Booked', h.booked
    ? `${fmtHours1(h.booked)}h from ${plural((h.ahead || []).length, 'block')} coming up${by}`
    : (it.unplanned && !it.estimate ? 'nothing yet: needs a plan' : 'nothing'));
  if (!h.booked && it.unplanned) booked.addClass('wtl-up-details-warn');
  blockList(h.ahead || [], false);
  if ((h.after || []).length) {
    const late = h.after.reduce((n, b) => n + b.hours, 0);
    line('After due', `${fmtHours1(late)}h booked after ${fmt(it.deadline)}: doesn't count`).addClass('wtl-up-details-warn');
    blockList(h.after, false);
  }

  // What it needs in all; with it, "needs a plan" means "not enough booked before the deadline".
  const need = line('Needs', '');
  const est = need.createEl('input', { type: 'text', cls: 'wtl-up-estimate', attr: { placeholder: 'e.g. 6h', 'aria-label': 'Hours it needs in all: 6, 1.5, 90m' } });
  est.value = it.estimate ? `${fmtHours1(it.estimate)}h` : '';
  est.addEventListener('click', e => e.stopPropagation());
  const sum = need.createSpan({ cls: 'wtl-up-estimate-sum' });
  if (it.estimate) {
    sum.setText(it.short
      ? ` · ${fmtHours1((h.logged || 0) + (h.booked || 0))}h done and booked: short ${fmtHours1(it.short)}h`
      : ' · covered by what\'s done and booked');
    sum.toggleClass('wtl-up-details-warn', !!it.short);
  } else if (it.suggest) {
    // Learned from finished tasks like it: say which, and take it with one click.
    est.setAttr('placeholder', `~${fmtHours1(it.suggest.hours)}h`);
    const like = it.suggest.from.slice(0, 3).map(x => `"${x.desc}" ${fmtHours1(x.hours)}h`).join(', ');
    sum.setText(` · similar tasks took: ${like}${it.suggest.from.length > 3 ? '…' : ''} `);
    sum.addClass('wtl-muted');
    const use = need.createEl('button', { cls: 'wtl-up-estimate-use', text: `Use ${fmtHours1(it.suggest.hours)}h` });
    use.onclick = e => { e.stopPropagation(); plugin.setEstimate(t, it.suggest.hours); };
  } else {
    sum.setText(' · how long it takes in all, to check you\'ve booked enough');
    sum.addClass('wtl-muted');
  }
  const saveEst = () => {
    const v = est.value.trim();
    const hours = parseHours(v);
    if (v && !hours) {
      new Notice('Type a length like 6, 1.5, 6h or 90m.');
      return;
    }
    if ((hours || null) !== (it.estimate || null)) plugin.setEstimate(t, hours);
  };
  est.addEventListener('keydown', e => { if (e.key === 'Enter') est.blur(); });
  est.addEventListener('change', saveEst);
  // Blocks still labelled with a task this note no longer has (reworded before renames
  // were followed): offer to move them here.
  for (const g of (plugin.orphanedTasks ? plugin.orphanedTasks(t.path, t.desc) : []).slice(0, 2)) {
    const r = line('Was it…', `"${g.desc}" (${plural(g.blocks, 'block')}) `);
    const mv = r.createEl('button', { text: 'Move them here' });
    mv.onclick = async e => {
      e.stopPropagation();
      await plugin.rekeyTasks([[g.key, { key: t.key, desc: t.desc, path: t.path }]]);
      new Notice(`${plural(g.blocks, 'block')} from "${g.desc}" now count for "${t.desc}".`);
      plugin.refreshUpcoming(0);
    };
  }
  const where = line('In', '');
  const link = where.createEl('a', { text: t.path.replace(/\.md$/, '') });
  link.onclick = () => plugin.openTask(t);

  // Add blocks to it by hand: any calendar block from the last weeks or coming up that
  // isn't counted for it yet. Before you type, your unlabelled blocks nearest to now.
  const counted = new Set([...(h.past || []), ...(h.ahead || [])].map(b => b.key).filter(Boolean));
  const pool = (data.blocks || []).filter(b => !counted.has(b.key));
  const add = box.createDiv({ cls: 'wtl-up-add' });
  const search = add.createEl('input', { type: 'search', cls: 'wtl-up-add-search', attr: { placeholder: 'Add a block: search your calendar…' } });
  const results = add.createDiv({ cls: 'wtl-up-add-results' });
  const now = Date.now();
  const show = () => {
    results.empty();
    const q = search.value.trim().toLowerCase();
    const hits = (q ? pool.filter(b => b.title.toLowerCase().includes(q)) : pool.filter(b => !(b.tasks || []).length))
      .sort((a, b) => Math.abs(a.start.valueOf() - now) - Math.abs(b.start.valueOf() - now));
    for (const b of hits.slice(0, 8)) {
      const r = results.createDiv({ cls: 'wtl-up-add-row' });
      r.createSpan({ cls: 'wtl-up-add-when', text: `${b.start.format('ddd MMM D, H:mm')}${b.end.valueOf() <= now ? '' : ' (coming up)'}` });
      const name = r.createSpan({ cls: 'wtl-up-add-title wtl-up-details-blocklink', text: `${b.title} · ${fmtSpan(b.hours)}` });
      name.setAttr('aria-label', 'Show it in Full Calendar');
      name.onclick = e => { e.stopPropagation(); plugin.showInCalendar(b.start, b.title); };
      const other = (b.tasks || []).filter(x => x.key !== t.key);
      if (other.length) {
        r.createSpan({ cls: 'wtl-up-add-other', text: `now: ${other.map(x => x.desc).join(', ')}` })
          .setAttr('aria-label', `${b.status === 'confirmed' ? 'Counted' : 'Guessed'} for ${other.map(x => x.desc).join(', ')}. Adding it here moves it to this task.`);
      }
      const btn = r.createEl('button', { text: 'Add' });
      btn.onclick = async e => {
        e.stopPropagation();
        btn.disabled = true;
        try {
          await plugin.linkBlock(b, t);
          btn.setText('Added');
          new Notice(`"${b.title}" (${b.start.format('ddd MMM D')}) now counts for "${t.desc}".`);
        } catch (err) {
          new Notice(`Weekly Time Log: ${err.message}`);
          btn.disabled = false;
        }
      };
    }
    if (!hits.length) results.createDiv({ cls: 'wtl-muted', text: q ? 'No blocks match.' : 'No unlabelled blocks nearby. Type to search all of them.' });
  };
  search.addEventListener('focus', show);
  search.addEventListener('input', show);
  search.addEventListener('click', e => e.stopPropagation());

  const acts = box.createDiv({ cls: 'wtl-up-details-actions' });
  const act = (label, fn, cls = '') => {
    const b = acts.createEl('button', { cls, text: label });
    b.onclick = e => { e.stopPropagation(); fn(e); };
  };
  act('Edit…', () => plugin.editTaskInModal(t));
  act('Open note', () => plugin.openTask(t));
  act('Schedule…', () => plugin.scheduleInCalendar(it), it.unplanned ? 'mod-cta' : '');
  act('Move…', e => moveMenu(plugin, it, data, e));
  act('Done', () => plugin.completeTask(t));
  if (it.unplanned) act('No plan needed', () => plugin.setNoPlanNeeded(t, true));
  else if (t.noPlan || (plugin.settings.noPlanNeeded || {})[t.key]) act('Needs a plan after all', () => plugin.setNoPlanNeeded(t, false));
  act('Delete…', () => plugin.deleteTask(t));
}

/** Meetings in the next week with open actions from earlier meetings with the same people (Meeting Log). */
function renderMeetingActions(root, plugin, data, state, redraw) {
  if (!data.meetings.length) return;
  const list = upSection(root, state, 'meetings', 'Before meetings', data.meetings.length, redraw);
  if (!list) return;
  for (const m of data.meetings) {
    const k = `${m.title}|${m.start.valueOf()}`;
    const open = state.open.has(k);
    const row = list.createDiv({ cls: 'wtl-up-row wtl-up-meeting' });
    row.createSpan({ cls: 'wtl-up-caret', text: open ? '▾' : '▸' });
    row.createSpan({ cls: 'wtl-up-text', text: m.title });
    row.createSpan({ cls: 'wtl-up-hours', text: plural(m.actions.length, 'action') });
    row.createSpan({ cls: 'wtl-up-when', text: m.start.format(m.start.isSame(moment(), 'day') ? 'h:mma' : 'ddd h:mma') });
    row.onclick = () => {
      if (open) state.open.delete(k); else state.open.add(k);
      redraw();
    };
    if (!open) continue;
    for (const a of m.actions) {
      const r = list.createDiv({ cls: 'wtl-up-row wtl-up-action' });
      const cb = r.createEl('input', { type: 'checkbox', cls: 'task-list-item-checkbox' });
      cb.onclick = e => {
        e.stopPropagation();
        const ml = plugin.meetingLog();
        if (ml) ml.completeTask(a);
      };
      const txt = r.createSpan({ cls: 'wtl-up-text', text: a.desc });
      txt.setAttr('aria-label', `${a.text}\nFrom ${a.meeting.title}, ${a.meeting.date.format('ddd MMM D')}`);
      txt.onclick = e => {
        const ml = plugin.meetingLog();
        if (ml) ml.openFile(a.meeting.file, e, a.line);
      };
      r.createSpan({ cls: 'wtl-up-when', text: a.meeting.date.format('MMM D') });
    }
  }
}

class UpcomingView extends ItemView {
  constructor(leaf, plugin) {
    super(leaf);
    this.plugin = plugin;
    this.state = upcomingState();
    this.seq = 0;
  }

  getViewType() { return UPCOMING_VIEW; }
  getDisplayText() { return 'Coming up'; }
  getIcon() { return 'calendar-clock'; }

  async onOpen() {
    this.contentEl.addClass('wtl-upcoming-view');
    await this.refresh();
  }

  /** `loud`: rebuilt now, and may ask Full Calendar for access (the Refresh button). */
  async refresh(loud = false) {
    const seq = ++this.seq;
    const data = await this.plugin.upcoming(loud, loud);
    if (seq !== this.seq) return;
    this.draw(data);
  }

  draw(data) {
    this.data = data;
    const top = this.contentEl.scrollTop;
    this.contentEl.empty();
    renderUpcoming(this.contentEl, this.plugin, data, this.state, {
      redraw: () => this.draw(this.data),
      refresh: () => this.refresh(true),
    });
    this.contentEl.scrollTop = top;
  }
}

function fmtSpan(h) {
  return h < 1 ? `${Math.round(h * 60)}m` : `${fmtHours1(h)}h`;
}

module.exports = class WeeklyTimeLogPlugin extends Plugin {
  async onload() {
    await this.loadSettings();

    this.registerView(VIEW_TYPE, leaf => new TimeLogView(leaf, this));
    this.registerView(TRACKER_VIEW, leaf => new TrackerView(leaf, this));
    this.addRibbonIcon('timer', 'Open tracker', () => this.openTracker());
    this.addCommand({ id: 'open-tracker', name: 'Open tracker', callback: () => this.openTracker() });
    this.addCommand({ id: 'track-stop', name: 'Track: stop', callback: () => this.stopActivity() });
    // One command per activity (bind to hotkeys / the mobile toolbar). New activities need a reload.
    for (const a of this.activities()) {
      this.addCommand({ id: `track-${a.name.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`, name: `Track: ${a.name}`, callback: () => this.startActivity(a.name) });
    }
    this.statusEl = this.addStatusBarItem();
    this.statusEl.addClass('wtl-status-timer');
    this.statusEl.onclick = () => this.openTracker();
    this.updateStatusBar();
    this.registerInterval(window.setInterval(() => this.updateStatusBar(), 30 * 1000));
    this.registerView(UPCOMING_VIEW, leaf => new UpcomingView(leaf, this));
    this.addRibbonIcon('calendar-clock', 'Open coming up', () => this.openUpcoming());
    this.addCommand({ id: 'open-upcoming', name: 'Open coming up', callback: () => this.openUpcoming() });
    this.dueEl = this.addStatusBarItem();
    this.dueEl.addClass('wtl-status-due', 'is-hidden');
    this.dueEl.onclick = () => this.openUpcoming();
    // Tasks dragged from Coming up onto Full Calendar.
    this.registerDomEvent(document, 'dragover', e => this.onDragOver(e), true);
    this.registerDomEvent(document, 'drop', e => this.onDrop(e), true);
    // Tasks this plugin adds to Full Calendar: click, right-click and drag are handled
    // here, before Full Calendar sees them (it only knows its own events).
    this.registerDomEvent(document, 'click', e => this.onExtraClick(e), true);
    this.registerDomEvent(document, 'contextmenu', e => this.onExtraMenu(e), true);
    this.registerDomEvent(document, 'mousedown', e => { const el = extraEl(e.target); if (el) el.draggable = true; }, true);
    this.registerDomEvent(document, 'dragstart', e => this.onExtraDragStart(e), true);
    // A calendar opened or rebuilt since: give it the tasks again.
    this.registerInterval(window.setInterval(() => this.applyExtraTasks(), 2000));
    // Events Full Calendar has twice (stale copies): have it rebuild them.
    this.registerInterval(window.setInterval(() => this.checkDuplicates(), 10 * 1000));
    // New or replaced aTimeLogger exports in the vault folder: re-read and redraw.
    const onFile = file => {
      if (!file || !file.path || !/\.csv$/i.test(file.path)) return;
      if (!normalizePath(file.path).startsWith(normalizePath(this.settings.importFolder || '') + '/')) return;
      this.refreshBlocks();
      this.refreshViews();
    };
    this.registerEvent(this.app.vault.on('create', onFile));
    this.registerEvent(this.app.vault.on('modify', onFile));
    this.registerEvent(this.app.vault.on('delete', onFile));
    this.addRibbonIcon('clock', 'Open weekly time log', () => this.openView());
    this.addCommand({ id: 'open', name: 'Open weekly time log', callback: () => this.openView() });
    this.addCommand({ id: 'projects', name: 'Show time on projects', callback: () => new ProjectsModal(this.app, this).open() });
    this.addCommand({
      id: 'review',
      name: 'Review this week\'s time blocks',
      callback: async () => {
        try {
          this.openReview(await this.buildReport(0));
        } catch (e) {
          new Notice(`Weekly Time Log: ${e.message}`);
        }
      },
    });
    this.addCommand({
      id: 'export-csv',
      name: 'Export this week to CSV',
      callback: async () => {
        try {
          await this.exportCsv(await this.buildReport(0));
        } catch (e) {
          new Notice(`Weekly Time Log: ${e.message}`);
        }
      },
    });
    this.addCommand({
      id: 'insert-block',
      name: 'Insert time log block in note',
      editorCallback: editor => editor.replaceSelection('```time-log\n```\n'),
    });
    this.registerMarkdownCodeBlockProcessor('time-log', (source, el, ctx) => {
      ctx.addChild(new TimeLogBlock(this, el, source, ctx.sourcePath));
    });
    this.addSettingTab(new TimeLogSettings(this.app, this));
    // Tag colours can change (theme switch, Colored Tags updates): re-read them.
    this.registerEvent(this.app.workspace.on('css-change', () => {
      this.tagBaseline = null;
      this.tagColorCache = null;
      this.refreshViews();
    }));

    // Background check: shortly after startup (lets Google events load), then every few hours.
    this.loadedAt = Date.now();
    this.app.workspace.onLayoutReady(() => {
      this.watchCalendar();
      this.registerInterval(window.setTimeout(() => this.weeklyCheck(), 60 * 1000));
      this.registerInterval(window.setInterval(() => this.weeklyCheck(), 3 * 60 * 60 * 1000));

      // Coming up: rebuilt a moment after a note with tasks changes, and when the day turns over.
      const touches = path => this.upcomingPaths && this.upcomingPaths.has(path);
      this.registerEvent(this.app.metadataCache.on('changed', (file, data, cache) => {
        this.followRenames(file.path, data);
        if (((cache && cache.listItems) || []).some(li => li.task !== undefined) || touches(file.path)) this.refreshUpcoming();
      }));
      this.registerEvent(this.app.vault.on('delete', file => { if (touches(file.path)) this.refreshUpcoming(); }));
      this.registerEvent(this.app.vault.on('rename', (file, old) => {
        if (old.endsWith('.md')) this.followNoteRename(old, file.path);
        if (touches(old)) this.refreshUpcoming();
      }));
      this.registerInterval(window.setInterval(() => {
        if (this.upcomingDay && this.upcomingDay !== moment().format('YYYY-MM-DD')) this.refreshUpcoming();
      }, 5 * 60 * 1000));
      if (!this.settings.upcomingOpened) {
        this.settings.upcomingOpened = true;
        this.saveSettings();
        this.openUpcoming(false);
      }
      this.refreshUpcoming();
    });
  }

  // ---- Calendar loading ---------------------------------------------------

  /**
   * Full Calendar loads Google events some time after Obsidian starts (and syncs
   * them later), and its API has no "loaded" event. So: check a cheap signature of
   * its events, every 3 s for the first two minutes and every minute after,
   * and redraw open logs whenever it changes.
   */
  watchCalendar() {
    let ticks = 0;
    let wasSettled = false;
    const redraw = () => {
      this.refreshBlocks();
      this.refreshViews();
    };
    const check = async () => {
      ticks++;
      // Anything drawn while the calendar was still loading gets one redraw once it settles.
      if (!wasSettled && this.calendarSettled()) {
        wasSettled = true;
        redraw();
      }
      if (ticks > 40 && ticks % 20 !== 0) return; // after ~2 min: once a minute
      if (!this.settings.token) return;
      let sig;
      try {
        this.silent = true;
        const events = (await this.calendarApi()).getEvents({}, []);
        let sum = 0;
        for (const e of events) sum = (sum + (e.startMillis || 0) % 1e9 + (e.endMillis || 0) % 1e9 + (e.title || '').length) % 1e12;
        sig = `${events.length}:${sum}`;
      } catch (e) {
        return; // Full Calendar not ready yet
      } finally {
        this.silent = false;
      }
      if (sig === this.calendarSig) return;
      this.calendarSig = sig;
      this.calendarChangedAt = Date.now();
      // Includes the first successful read: notes are drawn while Obsidian restores
      // tabs, often before this watcher starts, and may show an empty week.
      redraw();
    };
    check();
    this.registerInterval(window.setInterval(check, 3000));
  }

  /**
   * Full Calendar re-fetches a Google calendar when the mouse comes onto it (at most
   * every 5 minutes). If that lands while an event is being made there (a task dropped
   * on a time), it keeps two copies of the event: moving one leaves the other behind
   * as a "duplicate", and dragging the stale one says "Original event not found". When
   * that's still so on the next check (not just mid-sync), Full Calendar is asked to
   * rebuild its events, as it does when a calendar is added or removed.
   */
  async checkDuplicates() {
    if (!this.settings.token || this.checkingDuplicates) return;
    this.checkingDuplicates = true;
    try {
      this.silent = true;
      const n = duplicateEvents((await this.calendarApi()).getEvents({}, []));
      if (!n) {
        this.duplicatesSeen = false;
        return;
      }
      if (!this.duplicatesSeen) {
        this.duplicatesSeen = true;
        return;
      }
      if (Date.now() - (this.calendarRebuiltAt || 0) < 2 * 60 * 1000) return; // just did; don't loop
      this.calendarRebuiltAt = Date.now();
      this.duplicatesSeen = false;
      console.warn(`Weekly Time Log: Full Calendar has ${plural(n, 'event')} twice; asking it to reload its calendars.`);
      this.app.workspace.trigger('full-calendar:sources-changed');
    } catch (e) {
      // Full Calendar not ready yet
    } finally {
      this.silent = false;
      this.checkingDuplicates = false;
    }
  }

  /** False while the calendar may still be loading (so an empty week might not be empty). */
  calendarSettled() {
    if (Date.now() - (this.loadedAt || 0) > 2 * 60 * 1000) return true;
    if (!this.calendarSig || this.calendarSig.startsWith('0:')) return false;
    return Date.now() - this.calendarChangedAt > 6000;
  }

  onunload() {
    if (this.probeHost) this.probeHost.remove();
    if (this.dropHint) this.dropHint.remove();
    this.extraEvents = null;
    for (const cal of this.fullCalendars()) {
      const src = cal.getEventSourceById(FC_EXTRA);
      if (src) src.remove();
    }
  }

  // ---- Tracker -------------------------------------------------------------

  activities() {
    return parseActivities(this.settings.activities);
  }

  running() {
    return (this.settings.tracked || []).find(e => !e.end) || null;
  }

  async openTracker() {
    let leaf = this.app.workspace.getLeavesOfType(TRACKER_VIEW)[0];
    if (!leaf) {
      leaf = this.app.workspace.getRightLeaf(false) || this.app.workspace.getLeaf('tab');
      await leaf.setViewState({ type: TRACKER_VIEW, active: true });
    }
    this.app.workspace.revealLeaf(leaf);
  }

  /** Start an activity; whatever was running stops at the same moment. */
  async startActivity(name) {
    const now = Date.now();
    const run = this.running();
    if (run && run.activity === name) return;
    if (run) this.finish(run, now);
    this.settings.tracked.push({ id: `${now.toString(36)}${Math.random().toString(36).slice(2, 6)}`, activity: name, start: now, end: null });
    await this.trackChanged();
    new Notice(`Tracking ${name}`);
  }

  async stopActivity() {
    const run = this.running();
    if (!run) return new Notice('Nothing is being tracked.');
    this.finish(run, Date.now());
    await this.trackChanged();
  }

  /**
   * Every aTimeLogger entry from the CSVs in the import folder, de-duplicated across
   * overlapping exports. Files are re-read only when they change.
   */
  async loadImported() {
    const folder = (this.settings.importFolder || '').trim();
    const res = { entries: [], files: [], folder, missing: false };
    if (!folder) return res;
    this.importCache = this.importCache || new Map();
    const external = /^(\/|~)/.test(folder);
    let listing = [];
    try {
      if (external) {
        if (!Platform.isDesktopApp) return res;
        const fs = require('fs');
        const path = require('path');
        const dir = folder.replace(/^~/, require('os').homedir());
        if (!fs.existsSync(dir)) { res.missing = true; return res; }
        listing = fs.readdirSync(dir).filter(f => /\.csv$/i.test(f)).map(f => {
          const full = path.join(dir, f);
          return { path: full, name: f, mtime: fs.statSync(full).mtimeMs, read: () => fs.promises.readFile(full, 'utf8') };
        });
      } else {
        const adapter = this.app.vault.adapter;
        const dir = normalizePath(folder);
        if (!(await adapter.exists(dir))) { res.missing = true; return res; }
        const { files } = await adapter.list(dir);
        for (const f of files.filter(x => /\.csv$/i.test(x))) {
          const st = await adapter.stat(f);
          listing.push({ path: f, name: f.split('/').pop(), mtime: st ? st.mtime : 0, read: () => adapter.read(f) });
        }
      }
    } catch (e) {
      console.warn('Weekly Time Log: reading the aTimeLogger folder failed', e);
      return res;
    }
    const seen = new Set();
    for (const f of listing) {
      let cached = this.importCache.get(f.path);
      if (!cached || cached.mtime !== f.mtime) {
        cached = { mtime: f.mtime, ...parseATimeLogger(await f.read()) };
        this.importCache.set(f.path, cached);
      }
      res.files.push({ name: f.name, read: cached.read, used: cached.entries.length, skipped: cached.skipped, header: cached.header });
      for (const e of cached.entries) {
        const k = `${e.activity}|${e.start}|${e.end}`;
        if (seen.has(k)) continue;
        seen.add(k);
        res.entries.push(e);
      }
    }
    return res;
  }

  /** Close an entry; taps under 30 seconds count as accidental and are dropped. */  /** Close an entry; taps under 30 seconds count as accidental and are dropped. */
  finish(entry, at) {
    entry.end = at;
    if (at - entry.start < 30 * 1000) this.settings.tracked = this.settings.tracked.filter(e => e !== entry);
  }

  /** Edit (`patch`), delete (`patch` = null) or add (`entry` = null) a tracked entry. */
  async saveTracked(entry, patch) {
    const list = this.settings.tracked;
    if (!entry) {
      list.push({ id: `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`, ...patch });
    } else if (!patch) {
      this.settings.tracked = list.filter(e => e.id !== entry.id);
    } else {
      // Ending a running entry here, or restarting one: at most one runs at a time.
      if (!patch.end) for (const e of list) if (e !== entry && !e.end) e.end = patch.start;
      Object.assign(entry, patch);
    }
    this.settings.tracked.sort((a, b) => a.start - b.start);
    await this.trackChanged();
  }

  async trackChanged() {
    await this.saveSettings();
    this.updateStatusBar();
    for (const leaf of this.app.workspace.getLeavesOfType(TRACKER_VIEW)) leaf.view.draw();
    this.refreshBlocks();
    this.refreshViews();
  }

  updateStatusBar() {
    if (!this.statusEl) return;
    const run = this.running();
    this.statusEl.setText(run ? `⏱ ${run.activity} ${fmtDuration(Date.now() - run.start)}` : '');
    this.statusEl.toggleClass('is-hidden', !run);
  }

  /**
   * Tracked time in [start, end) as blocks: entries from the Tracker panel and from
   * aTimeLogger exports. Already labelled; the area comes from the Activities list.
   */
  trackedBlocks(start, end, imported = []) {
    const acts = new Map(this.activities().map(a => [a.name.toLowerCase(), a.area]));
    const s0 = start.valueOf();
    const e0 = end.valueOf();
    const out = [];
    const sources = [
      ...(this.settings.tracked || []).map(e => ({ ...e, source: 'Tracked', key: `tracked|${e.id}` })),
      ...imported.map(e => ({ ...e, source: 'aTimeLogger', key: `atl|${e.activity}|${e.start}` })),
    ];
    for (const e of sources) {
      const stop = e.end || Date.now();
      if (e.start >= e0 || stop <= s0 || e.start < s0) continue;
      const startM = moment(e.start);
      const endM = moment(stop);
      out.push({
        key: e.key, altKeys: [], legacyPrefix: null,
        calendarId: e.source === 'Tracked' ? 'tracked' : 'atimelogger', calendar: e.source, tracked: true, running: !e.end,
        trackedArea: acts.get(e.activity.toLowerCase()) || '',
        title: e.activity, description: e.note || '', explicitTags: [],
        start: startM, end: endM, date: startM.format('YYYY-MM-DD'),
        hours: Math.max(0, (stop - e.start) / 36e5),
      });
    }
    return out;
  }

  // ---- Background export & reminder ---------------------------------------

  /** Once a day: save last week's CSV and nudge if anything is unreviewed. */
  async weeklyCheck() {
    const s = this.settings;
    const today = moment().format('YYYY-MM-DD');
    if ((!s.autoExport && !s.remind) || s.lastCheck === today || !s.token) return;
    if (!this.calendarSettled()) {
      this.registerInterval(window.setTimeout(() => this.weeklyCheck(), 30 * 1000));
      return;
    }
    let report;
    try {
      this.silent = true; // never pop the access dialog from the background
      report = await this.buildReport(-1);
    } catch (e) {
      console.warn('Weekly Time Log: background check skipped:', e.message);
      return; // retried on the next interval
    } finally {
      this.silent = false;
    }
    if (!report.blocks.length) return; // calendar may still be loading; never save an empty week
    if (s.autoExport) await this.exportCsv(report, { quiet: true });
    const pending = report.blocks.filter(needsReview).length;
    if (pending && s.remind) this.remind(report, pending);
    s.lastCheck = today;
    await this.saveSettings();
  }

  remind(report, pending) {
    const range = `${report.start.format('MMM D')} – ${report.end.clone().subtract(1, 'day').format('MMM D')}`;
    const frag = createFragment(f => {
      f.createDiv({ text: `Time log for ${range}: ${plural(pending, 'block')} to review.` });
      const row = f.createDiv({ cls: 'wtl-notice-buttons' });
      const review = row.createEl('button', { text: 'Review', cls: 'mod-cta' });
      review.onclick = () => {
        notice.hide();
        this.openReview(report);
      };
      row.createEl('button', { text: 'Later' }).onclick = () => notice.hide();
    });
    const notice = new Notice(frag, 0);
  }

  openReview(report, onDone) {
    new ReviewModal(this.app, this, report, async () => {
      await this.autoSave(report);
      if (onDone) onDone();
      this.refreshViews();
    }).open();
  }

  /** Re-save a week's CSV after labels change (only if auto-export is on). */
  async autoSave(report) {
    if (this.settings.autoExport && report.blocks.length) await this.exportCsv(report, { quiet: true });
  }

  // v0.1 stored bare manual matches as `overrides`.
  migrateOverrides() {
    const old = this.settings.overrides;
    if (!old) return;
    for (const [key, v] of Object.entries(old)) {
      if (this.settings.annotations[key]) continue;
      this.settings.annotations[key] = v === '__none__'
        ? { kind: 'none', tags: [], title: '' }
        : { kind: 'task', task: v, taskPath: v.split('::')[0], taskDesc: v.split('::').slice(1).join('::'), tags: [], title: '' };
    }
    delete this.settings.overrides;
    this.saveSettings();
  }

  async loadSettings() {
    const local = (await this.loadData()) || {};
    this.settings = Object.assign({}, DEFAULTS, local);
    const shared = await this.readDataFile();
    if (shared) {
      for (const [k, v] of Object.entries(shared)) if (!LOCAL_KEYS.includes(k) && k !== 'version') this.settings[k] = v;
    }
    this.settings.annotations = this.settings.annotations || {};
    this.migrateOverrides();
    if (Array.isArray(this.settings.calendarIds)) {
      // The old allow-list left out calendars added after it was saved. Keep the ones
      // you had on; everything else now follows the default (on, except Tasks).
      this.settings.calendarChoices = this.settings.calendarChoices || {};
      for (const id of this.settings.calendarIds) this.settings.calendarChoices[id] = true;
      delete this.settings.calendarIds;
      this.migratedCalendars = true;
    }
    // First run with the vault file (or upgrade from plugin-only storage): write it out.
    if (!shared || this.migratedCalendars) await this.saveSettings();
  }

  async readDataFile() {
    const adapter = this.app.vault.adapter;
    const path = normalizePath(this.settings ? this.settings.dataFile : DEFAULT_DATA_FILE);
    try {
      if (!(await adapter.exists(path))) return null;
      return JSON.parse(await adapter.read(path));
    } catch (e) {
      // Never overwrite a file we couldn't parse; fall back to what's in memory.
      this.dataFileError = `${path}: ${e.message}`;
      new Notice(`Weekly Time Log: couldn't read ${path} (${e.message}). Not overwriting it.`);
      return null;
    }
  }

  async saveSettings() {
    const local = {};
    const shared = { version: 1 };
    for (const [k, v] of Object.entries(this.settings)) {
      if (LOCAL_KEYS.includes(k)) local[k] = v; else shared[k] = v;
    }
    await this.saveData(local);
    if (this.dataFileError) return;
    const adapter = this.app.vault.adapter;
    const path = normalizePath(this.settings.dataFile || DEFAULT_DATA_FILE);
    const folder = path.split('/').slice(0, -1).join('/');
    if (folder && !(await adapter.exists(folder))) await adapter.mkdir(folder);
    await adapter.write(path, JSON.stringify(shared, null, 2));
  }

  /** Opens the full log, optionally at the week starting `weekStart`. */
  async openView(weekStart = null) {
    let leaf = this.app.workspace.getLeavesOfType(VIEW_TYPE)[0];
    if (!leaf) {
      leaf = this.app.workspace.getLeaf('tab');
      await leaf.setViewState({ type: VIEW_TYPE, active: true });
    }
    this.app.workspace.revealLeaf(leaf);
    if (weekStart && leaf.view instanceof TimeLogView) {
      const { start } = await this.weekBounds(0);
      leaf.view.offset = Math.floor(weekStart.diff(start, 'days') / 7);
      await leaf.view.refresh();
    }
  }

  refreshViews() {
    for (const leaf of this.app.workspace.getLeavesOfType(VIEW_TYPE)) leaf.view.refresh();
    this.refreshBlocks();
    this.refreshUpcoming(); // labels and calendar changes move the hours there too
  }

  /** Re-render every time-log block in open notes (debounced: reviews fire many changes). */
  refreshBlocks() {
    window.clearTimeout(this.blockTimer);
    this.blockTimer = window.setTimeout(() => {
      for (const b of this.liveBlocks || []) if (!b.isUpcoming) b.render();
    }, 500);
  }

  // ---- Coming up -------------------------------------------------------------

  /** `reveal`: bring it to the front; otherwise it's just added to the right sidebar. */
  async openUpcoming(reveal = true) {
    let leaf = this.app.workspace.getLeavesOfType(UPCOMING_VIEW)[0];
    if (!leaf) {
      leaf = this.app.workspace.getRightLeaf(false) || this.app.workspace.getLeaf('tab');
      await leaf.setViewState({ type: UPCOMING_VIEW, active: reveal });
    }
    if (reveal) this.app.workspace.revealLeaf(leaf);
  }

  /** Rebuild Coming up a moment after the last change, then redraw everything showing it. */
  refreshUpcoming(delay = 1500) {
    window.clearTimeout(this.upcomingTimer);
    this.upcomingTimer = window.setTimeout(() => {
      this.upcomingPromise = null;
      this.upcoming(); // also updates the status bar, even with nothing open
      for (const leaf of this.app.workspace.getLeavesOfType(UPCOMING_VIEW)) {
        if (leaf.view instanceof UpcomingView) leaf.view.refresh();
      }
      for (const b of this.liveBlocks || []) if (b.isUpcoming) b.render();
    }, delay);
  }

  /**
   * The Coming up data, built once and shared by the panel, `show: upcoming` blocks
   * and the status bar. `force`: build it again now. `loud`: may ask Full Calendar
   * for access (only from a button you pressed; never in the background).
   */
  upcoming(force = false, loud = false) {
    if (force || !this.upcomingPromise) {
      this.upcomingPromise = this.buildUpcoming(loud).catch(e => {
        console.error('Weekly Time Log: coming up', e);
        return { error: e.message };
      });
      this.upcomingPromise.then(data => {
        this.upcomingData = data;
        this.updateDueStatus(data);
        this.syncExtraTasks();
      });
    }
    return this.upcomingPromise;
  }

  async buildUpcoming(loud) {
    const s = this.settings;
    const now = Date.now();
    const today = moment().format('YYYY-MM-DD');
    const canAsk = loud || !!s.token;

    let first = Number(s.weekStart) || 0;
    if (s.weekStart === 'calendar' && canAsk) {
      try {
        this.silent = !loud;
        first = await this.firstDay();
      } catch (e) {
        // calendar not ready: Sunday until it is
      } finally {
        this.silent = false;
      }
    }
    const day = moment().startOf('day');
    const weekStart = day.clone().subtract((day.day() - first + 7) % 7, 'days');
    const ahead = Math.max(1, parseInt(s.upcomingWeeks, 10) || DEFAULTS.upcomingWeeks);
    const back = Math.max(0, Number.isFinite(parseInt(s.upcomingLookback, 10)) ? parseInt(s.upcomingLookback, 10) : DEFAULTS.upcomingLookback);
    const from = weekStart.clone().subtract(back * 7, 'days');
    const horizon = weekStart.clone().add(ahead * 7, 'days');
    const tasks = await this.collectTasks(from.format('YYYY-MM-DD'));

    // Calendar blocks matched to tasks, scored a week at a time as in the weekly log.
    let blocks = [];
    let calendarError = null;
    if (!canAsk) {
      calendarError = 'open the weekly time log once to give it calendar access.';
    } else {
      try {
        this.silent = !loud;
        blocks = (await this.collectBlocks(from, horizon)).blocks;
      } catch (e) {
        calendarError = e.message;
      } finally {
        this.silent = false;
      }
      const tagCounts = this.collectVaultTags();
      for (const w = from.clone(); w.isBefore(horizon); w.add(7, 'days')) {
        const end = w.clone().add(7, 'days');
        const week = blocks.filter(b => !b.start.isBefore(w) && b.start.isBefore(end));
        if (week.length) this.rescore({ start: w.clone(), end, blocks: week, tasks, calendars: [], tagCounts });
      }
    }

    const skipTags = (s.upcomingSkipTags || '').split(/[\s,]+/).map(t => t.replace(/^#/, '').toLowerCase()).filter(Boolean);
    const skipped = t => t.tags.some(tg => {
      const l = tg.toLowerCase();
      return skipTags.some(k => l === k || l.startsWith(`${k}/`));
    });
    // Template folders hold placeholder tasks, not real ones.
    const plugins = this.app.plugins.plugins;
    const core = this.app.internalPlugins && this.app.internalPlugins.getPluginById && this.app.internalPlugins.getPluginById('templates');
    const templateDirs = [
      plugins['templater-obsidian'] && plugins['templater-obsidian'].settings && plugins['templater-obsidian'].settings.templates_folder,
      core && core.enabled && core.instance && core.instance.options && core.instance.options.folder,
    ].filter(Boolean).map(d => `${normalizePath(d)}/`);
    const open = tasks.filter(t => !t.done && !skipped(t) && !templateDirs.some(d => t.path.startsWith(d)));

    // Booked time counts up to the deadline (📅, else ⏳), not just to the ⏳ day.
    const dates = new Map(open.map(t => [t.key, deadlineOf(t)]));
    const hours = taskHours(blocks, k => dates.get(k), today, now);
    // A task you gave a time in Full Calendar (dragged into a slot) is a block of its own.
    for (const t of open) {
      const b = taskBlock(t);
      if (!b || b.end.valueOf() <= now) continue;
      if (!hours.has(t.key)) hours.set(t.key, { logged: 0, unreviewed: 0, booked: 0, past: [], ahead: [], after: [] });
      const h = hours.get(t.key);
      h.booked += b.hours;
      h.ahead.unshift({ title: 'this task, at the time you gave it', start: b.start, hours: b.hours, confirmed: true });
    }
    // What finished tasks took, kept for good (logged time only reaches back a few
    // weeks): estimates for new tasks are suggested from the ones like them.
    s.actuals = s.actuals || {};
    let learned = false;
    for (const t of tasks) {
      const h = t.done && hours.get(t.key);
      if (!h || h.logged < 0.25) continue;
      const took = Math.round(h.logged * 100) / 100;
      const prev = s.actuals[t.key];
      if (prev && prev.hours >= took) continue;
      s.actuals[t.key] = { desc: t.desc, tags: t.tags, hours: took, done: t.doneDate };
      learned = true;
    }
    if (learned) this.saveSettings();
    const pool = Object.values(s.actuals).map(a => ({ desc: a.desc, tags: a.tags || [], hours: a.hours, words: uniqTokens(a.desc) }));

    const ws = weekStart.format('YYYY-MM-DD');
    // Only say something needs a plan once the calendar is in, or everything would look unbooked.
    const knowBooked = !calendarError && this.calendarSettled();
    const quiet = s.noPlanNeeded || {};
    const items = open.map(t => {
      const date = taskDate(t);
      const it = { task: t, date, bucket: bucketOf(date, today, ws), hours: hours.get(t.key) || null };
      it.deadline = deadlineOf(t);
      it.estimate = t.estimate || Number((s.estimates || {})[t.key]) || null;
      if (it.estimate) {
        const h = it.hours || {};
        const short = it.estimate - (h.logged || 0) - (h.booked || 0);
        it.short = short >= 0.25 ? short : 0; // under 15 minutes is close enough
      } else {
        it.suggest = suggestEstimate(t, pool);
      }
      it.unplanned = knowBooked && needsPlan(it, today, quiet, s.planRule);
      return it;
    }).sort((a, b) => (a.date || '~').localeCompare(b.date || '~')
      || a.task.priority - b.task.priority || a.task.desc.localeCompare(b.task.desc));
    if (knowBooked) this.planNag(items.filter(i => i.unplanned));

    this.upcomingPaths = new Set(open.map(t => t.path));
    this.upcomingDay = today;
    return {
      today,
      weekStart: ws,
      horizon: horizon.format('YYYY-MM-DD'),
      items,
      ahead: blocks.filter(b => b.end.valueOf() > now),
      blocks: blocks.filter(b => !b.tracked), // every block read (last weeks to weeks ahead), to add to a task by hand
      meetings: await this.meetingActions(blocks, now),
      calendarError,
    };
  }

  meetingLog() {
    const ml = this.app.plugins.enabledPlugins.has(MEETING_LOG_ID) && this.app.plugins.plugins[MEETING_LOG_ID];
    return ml && Array.isArray(ml.meetings) && typeof ml.openTasks === 'function'
      && typeof ml.prefillFromEvent === 'function' ? ml : null;
  }

  /**
   * Calendar events in the next 7 days, each with the open actions from earlier
   * meetings with the same people (or, for events with no people, the same tags),
   * as Meeting Log knows them. A repeating meeting is listed once, at its next time.
   */
  async meetingActions(blocks, now) {
    const ml = this.meetingLog();
    if (!ml) return [];
    const out = [];
    const seen = new Set();
    const until = now + 7 * 864e5;
    for (const b of blocks) {
      const at = b.start.valueOf();
      const name = b.title.toLowerCase();
      if (b.tracked || at < now || at > until || seen.has(name)) continue;
      seen.add(name);
      let who;
      try {
        who = ml.prefillFromEvent({ title: b.title, start: b.start, end: b.end, allDay: false });
      } catch (e) {
        continue;
      }
      const people = who.people.map(p => p.toLowerCase());
      const tags = who.tags.map(t => t.toLowerCase());
      if (!people.length && !tags.length) continue;
      const earlier = ml.meetings.filter(m => m.openLines.length && m.date.isBefore(b.start, 'day') && (people.length
        ? m.people.some(p => people.includes(p.toLowerCase()))
        : m.tags.some(t => tags.includes(t.toLowerCase()))));
      if (!earlier.length) continue;
      const actions = (await ml.openTasks(earlier)).map(a => ({
        ...a, desc: (parseTask(a.raw, a.meeting.file.path, a.line) || {}).desc || a.text,
      }));
      if (actions.length) out.push({ title: b.title, start: b.start, actions });
    }
    return out;
  }

  updateDueStatus(data) {
    if (!this.dueEl) return;
    const items = data.items || [];
    const late = items.filter(i => i.bucket === 'late').length;
    const today = items.filter(i => i.bucket === 'today').length;
    const unplanned = items.filter(i => i.unplanned).length;
    const bits = [unplanned && `${unplanned} to plan`, late && `${late} late`, today && `${today} today`].filter(Boolean);
    this.dueEl.setText(bits.join(' · '));
    this.dueEl.setAttr('aria-label', 'Open coming up');
    this.dueEl.toggleClass('is-hidden', !bits.length);
    this.dueEl.toggleClass('is-late', !!(late || unplanned));
  }

  /** Once a day, while anything needs a plan: say so, with a way straight to the panel. */
  planNag(unplanned) {
    const s = this.settings;
    const today = moment().format('YYYY-MM-DD');
    if (!unplanned.length || s.lastPlanNag === today) return;
    s.lastPlanNag = today;
    this.saveSettings();
    const names = unplanned.slice(0, 3).map(i => `• ${i.task.desc}${i.short ? ` (short ${fmtHours1(i.short)}h)` : ''}`).join('\n') + (unplanned.length > 3 ? `\n• and ${unplanned.length - 3} more` : '');
    const frag = document.createDocumentFragment();
    frag.createDiv({ text: `Not enough time booked for ${plural(unplanned.length, 'task')} coming up:` });
    frag.createDiv({ cls: 'wtl-nag-list', text: names });
    frag.createEl('a', { text: 'Plan them now' });
    const notice = new Notice(frag, 0); // stays until clicked
    notice.noticeEl.addEventListener('click', () => this.openUpcoming());
  }

  /** Task keys and lines per note, as last read (path -> [{ key, line }]). */
  get taskLines() {
    if (!this._taskLines) this._taskLines = new Map();
    return this._taskLines;
  }

  /**
   * A task is known by its note and its wording. When you reword one (same line, new
   * text), everything kept for it moves to the new wording: its blocks, estimate and
   * the rest. `data`: the note's text now. Lines are compared with the last read.
   */
  followRenames(path, data) {
    const before = this.taskLines.get(path);
    const now = [];
    (data || '').split('\n').forEach((l, i) => {
      const t = parseTask(l, path, i);
      if (t && t.desc) now.push(t);
    });
    this.taskLines.set(path, now.map(t => ({ key: t.key, line: t.line })));
    if (!before) return;
    const had = new Set(before.map(x => x.key));
    const has = new Set(now.map(t => t.key));
    const gone = before.filter(x => !has.has(x.key));
    let fresh = now.filter(t => !had.has(t.key));
    const moves = [];
    for (const g of gone) {
      // The new wording on the same line; or, if just one task changed, wherever it went.
      const t = fresh.find(x => x.line === g.line) || (gone.length === 1 && fresh.length === 1 ? fresh[0] : null);
      if (!t) continue;
      moves.push([g.key, t]);
      fresh = fresh.filter(x => x !== t);
    }
    if (moves.length) this.rekeyTasks(moves).then(changed => changed && this.refreshUpcoming(0));
  }

  /**
   * Tasks in a note that blocks are still labelled with but that aren't in it any more
   * (reworded, or deleted): [{ key, desc, blocks }], most like `desc` first.
   */
  orphanedTasks(path, desc) {
    const live = new Set((this.taskLines.get(path) || []).map(x => x.key));
    if (!live.size) return [];
    const out = new Map();
    for (const a of Object.values(this.settings.annotations || {})) {
      const ts = a.kind === 'task' ? [{ key: a.task, desc: a.taskDesc, path: a.taskPath }] : (a.kind === 'mix' && a.tasks) || [];
      for (const x of ts) {
        if (!x.key || x.path !== path || live.has(x.key)) continue;
        const o = out.get(x.key) || { key: x.key, desc: x.desc || x.key, blocks: 0 };
        o.blocks++;
        out.set(x.key, o);
      }
    }
    const words = uniqTokens(desc);
    return [...out.values()].sort((a, b) => similarity(words, uniqTokens(b.desc)) - similarity(words, uniqTokens(a.desc)));
  }

  /** A note was renamed: its tasks' keys start with its path, so move them along. */
  followNoteRename(oldPath, newPath) {
    const s = this.settings;
    const keys = new Set([
      ...Object.values(s.annotations || {}).flatMap(a => [a.task, ...(a.tasks || []).map(x => x.key)]),
      ...['estimates', 'noPlanNeeded', 'actuals'].flatMap(n => Object.keys(s[n] || {})),
      ...Object.values(s.notFor || {}).flat(),
    ].filter(k => k && k.startsWith(`${oldPath}::`)));
    const lines = this.taskLines.get(oldPath);
    this.taskLines.delete(oldPath);
    if (lines) this.taskLines.set(newPath, lines.map(x => ({ ...x, key: `${newPath}::${x.key.slice(oldPath.length + 2)}` })));
    if (!keys.size) return;
    const moves = [...keys].map(k => {
      const desc = k.slice(oldPath.length + 2);
      return [k, { key: `${newPath}::${desc}`, desc, path: newPath }];
    });
    this.rekeyTasks(moves).then(changed => changed && this.refreshUpcoming(0));
  }

  /**
   * Moves everything kept under a task's old key to its new one. `moves`: [[oldKey,
   * { key, desc, path }]]. True if anything moved.
   */
  async rekeyTasks(moves) {
    const s = this.settings;
    const to = new Map(moves.filter(([k, t]) => k !== t.key));
    if (!to.size) return false;
    let n = 0;
    for (const a of Object.values(s.annotations || {})) {
      if (a.kind === 'task' && to.has(a.task)) {
        const t = to.get(a.task);
        Object.assign(a, { task: t.key, taskDesc: t.desc, taskPath: t.path });
        n++;
      }
      for (const x of (a.kind === 'mix' && a.tasks) || []) {
        if (!to.has(x.key)) continue;
        const t = to.get(x.key);
        Object.assign(x, { key: t.key, desc: t.desc, path: t.path });
        n++;
      }
    }
    for (const name of ['estimates', 'noPlanNeeded', 'actuals']) {
      const m = s[name] || {};
      for (const [k, t] of to) {
        if (!(k in m)) continue;
        m[t.key] = name === 'actuals' ? { ...m[k], desc: t.desc } : m[k];
        delete m[k];
        n++;
      }
    }
    for (const [bk, keys] of Object.entries(s.notFor || {})) {
      if (!keys.some(k => to.has(k))) continue;
      s.notFor[bk] = keys.map(k => (to.has(k) ? to.get(k).key : k));
      n++;
    }
    if (n) await this.saveSettings();
    return n > 0;
  }

  /** How many hours a task needs in all (null clears it). */
  async setEstimate(task, hours) {
    const s = this.settings;
    s.estimates = s.estimates || {};
    if (hours) s.estimates[task.key] = Math.round(hours * 100) / 100;
    else delete s.estimates[task.key];
    await this.saveSettings();
    // What you set here replaces an #est_… on its line, so there's only ever one.
    if (task.estimate) await this.editTask(task, withoutEstimate, 'change');
    this.refreshUpcoming(0);
  }

  /** "No plan needed" for a small task (or undo it). */
  async setNoPlanNeeded(task, on) {
    const s = this.settings;
    s.noPlanNeeded = s.noPlanNeeded || {};
    if (on) s.noPlanNeeded[task.key] = moment().format('YYYY-MM-DD');
    else delete s.noPlanNeeded[task.key];
    await this.saveSettings();
    if (!on && task.noPlan) await this.editTask(task, withoutNoPlan, 'change');
    this.refreshUpcoming(0);
  }

  // ---- Planning ----------------------------------------------------------------

  /** Opens Full Calendar at a block's day and time, and makes the block (found by `title`) flash. */
  async showInCalendar(start, title) {
    if (!this.app.commands.executeCommandById(`${FC_ID}:full-calendar-open`)) {
      new Notice('Full Calendar Remastered is not enabled.');
      return;
    }
    // The view can take a moment to build its calendar after opening.
    let leaf = null;
    for (let i = 0; i < 30; i++) {
      leaf = this.app.workspace.getLeavesOfType('full-calendar-view').find(l => l.view && !l.view.inSidebar && l.view.fullCalendarView);
      if (leaf) break;
      await new Promise(r => window.setTimeout(r, 100));
    }
    const cal = leaf && leaf.view.fullCalendarView;
    if (!cal || typeof cal.gotoDate !== 'function') {
      new Notice(`Full Calendar is open; go to ${start.format('ddd MMM D, H:mm')} to find it.`);
      return;
    }
    cal.gotoDate(start.toDate());
    if (typeof cal.scrollToTime === 'function') cal.scrollToTime(moment.max(start.clone().subtract(1, 'hour'), start.clone().startOf('day')).format('HH:mm:ss'));
    window.setTimeout(() => {
      const day = start.format('YYYY-MM-DD');
      for (const el of leaf.view.containerEl.querySelectorAll('.fc-event')) {
        const col = el.closest('[data-date]');
        if ((col && col.getAttribute('data-date') !== day) || !(el.textContent || '').includes(title)) continue;
        el.addClass('wtl-flash');
        window.setTimeout(() => el.removeClass('wtl-flash'), 2600);
      }
    }, 350);
  }

  /** Opens Full Calendar, to drag the task onto it. */
  scheduleInCalendar(it) {
    if (!this.app.commands.executeCommandById(`${FC_ID}:full-calendar-open`)) {
      new Notice('Full Calendar Remastered is not enabled.');
      return;
    }
    new Notice(`Drag "${it.task.desc}" from Coming up onto a time in the calendar (any week) to book a block for it, ` +
      'or onto a block you already have to use that one. Drop it on a day to move it there.', 8000);
  }

  // ---- Tasks Full Calendar leaves out ----------------------------------------

  /**
   * Full Calendar puts tasks on one date, its "Calendar display date field" (⏳ or 📅),
   * and leaves out tasks that only have the other. Those are added to its calendars
   * here as events of their own (from Coming up, so tags left out there are left out
   * here too), in the colour of its Tasks calendar. Full Calendar itself isn't changed.
   */
  async syncExtraTasks() {
    const data = this.upcomingData;
    const fc = this.app.plugins.enabledPlugins.has(FC_ID) && this.app.plugins.plugins[FC_ID];
    if (!fc || !data || !data.items) return;
    let shown = 'scheduledDate';
    this.extraColor = null;
    try {
      const saved = await fc.loadData();
      shown = (saved && saved.tasksIntegration && saved.tasksIntegration.calendarDisplayDateTarget) || shown;
      const src = ((saved && saved.calendarSources) || []).find(x => x.type === 'tasks');
      this.extraColor = (src && src.color) || null;
    } catch (e) {
      // unreadable: Full Calendar's defaults
    }
    // The date the left-out tasks have, and the one they don't.
    const has = { scheduledDate: 'due', dueDate: 'scheduled' }[shown];
    const lacks = has === 'due' ? 'scheduled' : 'due';
    const items = this.settings.fcAllTasks && has ? data.items.filter(it => it.task[has] && !it.task[lacks]) : [];
    this.extraItems = items;
    this.extraEvents = items.map((it, i) => {
      const t = it.task;
      const b = taskBlock(t);
      return {
        id: `wtl-task-${i}`,
        title: t.desc,
        ...(b ? { start: b.start.toDate(), end: b.end.toDate(), allDay: false } : { start: t[has], allDay: true }),
        editable: false, // Full Calendar can't move what it doesn't know; dragging is handled here
        classNames: ['wtl-fc-task', `wtl-fc-task-${i}`],
      };
    });
    this.extraVersion = (this.extraVersion || 0) + 1;
    this.applyExtraTasks();
  }

  /** The FullCalendar instances of the Full Calendar views open now. */
  fullCalendars() {
    const out = [];
    for (const type of FC_VIEWS) {
      for (const leaf of this.app.workspace.getLeavesOfType(type)) {
        const cal = leaf.view && leaf.view.fullCalendarView;
        if (cal && typeof cal.addEventSource === 'function') out.push(cal);
      }
    }
    return out;
  }

  /** Puts the tasks from `syncExtraTasks` on every open calendar, again whenever one reloads its events. */
  applyExtraTasks() {
    if (!this.extraEvents) return;
    for (const cal of this.fullCalendars()) {
      if (cal.wtlHooked !== this) {
        cal.wtlHooked = this;
        // Full Calendar drops every event source when it resyncs.
        cal.on('eventsSet', () => window.setTimeout(() => this.applyExtraTasks(), 0));
      }
      // Full Calendar's own event elements get their checkbox when they're drawn; these get theirs here.
      if (cal.el && cal.wtlObserved !== this) {
        cal.wtlObserved = this;
        const watch = new MutationObserver(() => this.addExtraChecks(cal.el));
        watch.observe(cal.el, { childList: true, subtree: true });
        this.register(() => watch.disconnect());
      }
      const color = this.settings.fcTaskColor || this.extraColor;
      const drawn = `${this.extraVersion}|${color}`;
      const src = cal.getEventSourceById(FC_EXTRA);
      if (src && cal.wtlExtra === drawn) continue;
      if (src) src.remove();
      cal.wtlExtra = drawn;
      const look = color ? { backgroundColor: color, borderColor: color } : {};
      cal.addEventSource({ id: FC_EXTRA, events: this.extraEvents.map(ev => ({ ...ev, ...look })) });
    }
  }

  /** A tick box on each added task, where Full Calendar puts its own (Full Calendar's classes, for its look). */
  addExtraChecks(root) {
    for (const el of root.querySelectorAll('.wtl-fc-task')) {
      if (el.querySelector('.wtl-fc-check')) continue;
      const it = this.extraItem(el);
      const at = el.querySelector('.fc-event-time') || el.querySelector('.fc-event-title') || el.querySelector('.fc-list-event-title');
      if (!it || !at) continue;
      const cb = createEl('input', { type: 'checkbox', cls: ['wtl-fc-check', 'ofc-checkbox-white'] });
      cb.onclick = e => {
        e.stopPropagation();
        this.completeTask(it.task);
      };
      at.addClass('ofc-has-checkbox');
      at.prepend(cb);
    }
  }

  /** The Coming up item behind an added task's element. */
  extraItem(el) {
    const m = el && el.className.match(/\bwtl-fc-task-(\d+)\b/);
    return m && this.extraItems ? this.extraItems[Number(m[1])] || null : null;
  }

  /** As with Full Calendar's own tasks: click edits it in the Tasks dialog, Cmd/Ctrl-click opens its note. */
  onExtraClick(e) {
    if (e.target.closest && e.target.closest('.wtl-fc-check')) return; // ticking it off
    const it = this.extraItem(extraEl(e.target));
    if (!it) return;
    e.preventDefault();
    e.stopPropagation();
    if (e.metaKey || e.ctrlKey) this.openTask(it.task);
    else this.editTaskInModal(it.task);
  }

  onExtraMenu(e) {
    const it = this.extraItem(extraEl(e.target));
    if (!it || !this.upcomingData) return;
    e.preventDefault();
    e.stopPropagation();
    moveMenu(this, it, this.upcomingData, e);
  }

  /**
   * Dragging an added task moves it to the day it's dropped on, time or not. It's the
   * task itself on the calendar, so dropping it never books a new event (that's what
   * dragging from Coming up is for).
   */
  onExtraDragStart(e) {
    const el = extraEl(e.target);
    const it = this.extraItem(el);
    if (!it) return;
    e.stopPropagation();
    e.dataTransfer.setData('text/plain', it.task.desc);
    e.dataTransfer.effectAllowed = 'copyMove';
    this.dragging = { ...it, moveOnly: true };
    el.addEventListener('dragend', () => this.endDrag(), { once: true });
  }

  // ---- Dragging tasks onto Full Calendar -------------------------------------

  /** What dropping here would do, as a label by the cursor; and lets the drop happen. */
  onDragOver(e) {
    if (!this.dragging) return;
    const spot = calendarSpotAt(e.clientX, e.clientY);
    if (!spot) return this.hideDropHint();
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
    const day = moment(spot.date).format('ddd MMM D');
    const hours = Number(this.settings.blockHours) || 1;
    const block = !this.dragging.moveOnly && this.blockAt(spot);
    const at = spot.time && `${fmtSpan(hours)} · ${day}, ${moment(spot.time, 'HH:mm').format('H:mm')}`;
    const text = block
      ? `Use "${block.title}" (${block.start.format('H:mm')}–${block.end.format('H:mm')}) for this`
      : spot.time && !this.dragging.moveOnly
        ? `Book ${at}`
        : `Move to ${day}`;
    if (!this.dropHint) this.dropHint = document.body.createDiv({ cls: 'wtl-drop-hint' });
    this.dropHint.setText(text);
    this.dropHint.style.left = `${e.clientX + 14}px`;
    this.dropHint.style.top = `${e.clientY + 14}px`;
    this.dropHint.removeClass('is-hidden');
  }

  /**
   * The block a task was dropped onto: one of your blocks in that slot, the one whose
   * title is under the cursor if there are several. Null over empty time.
   */
  blockAt(spot) {
    if (!spot || !spot.time || !spot.event || !this.upcomingData) return null;
    const from = moment(`${spot.date} ${spot.time}`, 'YYYY-MM-DD HH:mm').valueOf();
    const to = from + 30 * 60 * 1000;
    const hits = (this.upcomingData.blocks || []).filter(b => b.start.valueOf() < to && b.end.valueOf() > from);
    return hits.find(b => b.title.trim() === spot.event) || hits.find(b => spot.event.includes(b.title.trim()))
      || (hits.length === 1 ? hits[0] : null);
  }

  hideDropHint() {
    if (this.dropHint) this.dropHint.addClass('is-hidden');
  }

  endDrag() {
    this.dragging = null;
    this.hideDropHint();
  }

  async onDrop(e) {
    const it = this.dragging;
    if (!it) return;
    const spot = calendarSpotAt(e.clientX, e.clientY);
    this.endDrag();
    if (!spot) return;
    e.preventDefault();
    e.stopPropagation();
    const t = it.task;
    if (!spot.time || it.moveOnly) {
      await this.setTaskDate(t, spot.date);
      new Notice(`Moved "${t.desc}" to ${moment(spot.date).format('ddd MMM D')}.`);
      return;
    }
    // Dropped on a block you already have: that block is for this task, nothing new is made.
    const block = this.blockAt(spot);
    if (block) {
      try {
        await this.linkBlock(block, t);
        new Notice(`"${block.title}" (${block.start.format('ddd MMM D, H:mm')}) now counts for "${t.desc}".`);
      } catch (err) {
        new Notice(`Weekly Time Log: ${err.message}`);
      }
      return;
    }
    const start = moment(`${spot.date} ${spot.time}`, 'YYYY-MM-DD HH:mm');
    const end = start.clone().add((Number(this.settings.blockHours) || 1) * 60, 'minutes');
    try {
      const cal = await this.planCalendar();
      if (await this.createBlock(cal.id, t.desc, start, end)) {
        const linked = await this.linkNewBlock(cal.id, t, start);
        new Notice(`Booked ${start.format('ddd MMM D, H:mm')}–${end.format('H:mm')} for "${t.desc}" on ${cal.name}. ` +
          (linked ? 'Rename it in Full Calendar to what you\'ll be doing ("Writing"); it stays counted for the task.'
            : 'Stretch it in the calendar to change its length.'));
        this.refreshViews();
      }
    } catch (err) {
      new Notice(`Weekly Time Log: ${err.message}`);
    }
  }

  /**
   * Labels a block just booked for `task` with it, so the block keeps counting for the
   * task after you rename it (labels follow the event's id, not its title). True if done.
   */
  async linkNewBlock(calendarId, task, start) {
    for (let i = 0; i < 6; i++) {
      try {
        const { blocks } = await this.collectBlocks(start.clone().startOf('day'), start.clone().startOf('day').add(1, 'day'));
        const b = blocks.find(x => x.calendarId === calendarId && x.title === task.desc.trim() && x.start.valueOf() === start.valueOf());
        if (b) {
          await this.linkBlock(b, task);
          return true;
        }
      } catch (e) {
        console.warn('Weekly Time Log: linking the new block', e);
      }
      await new Promise(r => window.setTimeout(r, 800));
    }
    return false;
  }

  /** The calendar dropped blocks go on: the one picked in settings, else one called "Planned", else the first that takes new events. */
  async planCalendar() {
    const api = await this.calendarApi();
    const canCreate = id => {
      try {
        const c = api.getProviderCapabilities(id);
        return !!(c && c.canCreate);
      } catch (e) {
        return false;
      }
    };
    const cals = (api.getCalendarSources() || []).filter(src => src.type !== 'tasks' && canCreate(src.id));
    const cal = cals.find(c => c.id === this.settings.planCalendar) || cals.find(c => /plan/i.test(c.name || '')) || cals[0];
    if (!cal) throw new Error('none of your Full Calendar calendars can take new events.');
    return { id: cal.id, name: cal.name || cal.id };
  }

  /** Makes a calendar event titled like the task, so the log matches it to the task. Asks for "Write events" access the first time. */
  async createBlock(calendarId, title, start, end) {
    const event = {
      type: 'single', title, allDay: false, date: start.format('YYYY-MM-DD'),
      endDate: end.isSame(start, 'day') ? null : end.format('YYYY-MM-DD'), // past midnight: ends the next day
      startTime: start.format('HH:mm'), endTime: end.format('HH:mm'),
    };
    const api = await this.calendarApi();
    try {
      return await api.createEvent(calendarId, event);
    } catch (e) {
      if (!/missing required scope/i.test(e.message)) throw e;
      return (await this.requestWriteAccess()).createEvent(calendarId, event);
    }
  }

  async requestWriteAccess() {
    const fc = this.fullCalendar();
    const token = await fc.api.requestAccess(
      this.manifest.id,
      'Read your calendar blocks to build a weekly time log matched to Tasks, and add a block when you drag a task ' +
        'from Coming up onto the calendar. Settings access is optional.',
      ['events:read', 'providers:read', 'settings:read', 'events:write'],
    );
    if (!token) throw new Error('Calendar access was not granted, so nothing was booked.');
    this.settings.token = token;
    await this.saveSettings();
    return fc.api.withToken(token);
  }

  /**
   * A block isn't for this task (a wrong guess, or one added by mistake): its label for
   * the task is dropped, and the task is never guessed for it again (here or in the log).
   */
  async notForTask(blockKey, task) {
    const s = this.settings;
    s.notFor = s.notFor || {};
    const no = s.notFor[blockKey] || (s.notFor[blockKey] = []);
    if (!no.includes(task.key)) no.push(task.key);
    const a = s.annotations[blockKey];
    if (a && a.kind === 'task' && a.task === task.key) delete s.annotations[blockKey];
    else if (a && a.kind === 'mix' && (a.tasks || []).some(x => x.key === task.key)) {
      a.tasks = a.tasks.filter(x => x.key !== task.key);
      if (!a.tasks.length && !(a.extraTags || []).length) delete s.annotations[blockKey];
    }
    await this.saveSettings();
    this.refreshViews();
  }

  /** Labels one of your calendar blocks with a task, as confirming it in the log would. */
  async linkBlock(block, task) {
    const no = (this.settings.notFor || {})[block.key];
    if (no && no.includes(task.key)) this.settings.notFor[block.key] = no.filter(k => k !== task.key);
    const day = block.start.clone().startOf('day');
    const report = { start: day, end: day.clone().add(1, 'day'), blocks: [block], tasks: [task], tagCounts: this.collectVaultTags() };
    await this.annotate(report, block, { kind: 'task', task });
    this.refreshViews();
  }

  /** Opens a task's note at its line. */
  async openTask(task) {
    const file = this.app.vault.getAbstractFileByPath(task.path);
    if (!(file instanceof TFile)) return;
    await this.app.workspace.getLeaf(false).openFile(file, { eState: { line: task.line } });
  }

  /** Changes a task's line in its note with `edit(line) -> line`, if it can still be found. */
  async editTask(task, edit, what) {
    const file = this.app.vault.getAbstractFileByPath(task.path);
    if (!(file instanceof TFile)) return;
    let found = false;
    await this.app.vault.process(file, data => {
      const lines = data.split('\n');
      const i = lineOf(lines, task);
      if (i < 0) return data;
      found = true;
      lines[i] = edit(lines[i]);
      return lines.join('\n');
    });
    if (!found) new Notice(`That task has changed since it was listed; open its note to ${what} it.`);
  }

  /** The Tasks plugin's own edit dialog for a task; what you save there goes back on its line. */
  async editTaskInModal(task) {
    const tasks = this.app.plugins.enabledPlugins.has(TASKS_ID) && this.app.plugins.plugins[TASKS_ID];
    const api = tasks && tasks.apiV1;
    if (!api || typeof api.editTaskLineModal !== 'function') {
      new Notice('The Tasks plugin isn\'t enabled, so opening the task\'s note instead.');
      return this.openTask(task);
    }
    const updated = await api.editTaskLineModal(task.raw); // resolves only when you save
    if (updated && updated !== task.raw) await this.editTask(task, () => updated, 'edit');
  }

  /** Ticks a task off, through the Tasks plugin when it's there (done date, recurrence). */
  completeTask(task) {
    const tasks = this.app.plugins.enabledPlugins.has(TASKS_ID) && this.app.plugins.plugins[TASKS_ID];
    const api = tasks && tasks.apiV1;
    return this.editTask(task, line => (api && api.executeToggleTaskDoneCommand
      ? api.executeToggleTaskDoneCommand(line, task.path).replace(/\n$/, '') // a recurring task adds its next line
      :`${line.replace(/\[.\]/, '[x]').replace(/\s*$/, '')} ✅ ${moment().format('YYYY-MM-DD')}`), 'tick');
  }

  /** Deletes a task from its note, with anything indented under it, after asking. */
  async deleteTask(task) {
    const file = this.app.vault.getAbstractFileByPath(task.path);
    if (!(file instanceof TFile)) return;
    const changed = () => new Notice('That task has changed since it was listed; open its note to delete it.');
    const find = data => {
      const lines = data.split('\n');
      const at = lineOf(lines, task);
      return at < 0 ? null : { lines, at, item: lines.slice(at, at + itemLength(lines, at)) };
    };
    const shown = find(await this.app.vault.read(file));
    if (!shown) return changed();
    new DeleteTaskModal(this.app, task, shown.item.slice(1), async () => {
      let done = false;
      await this.app.vault.process(file, data => {
        const now = find(data);
        // Only ever delete exactly what was shown.
        if (!now || now.item.join('\n') !== shown.item.join('\n')) return data;
        now.lines.splice(now.at, now.item.length);
        done = true;
        return now.lines.join('\n');
      });
      if (done) new Notice(`Deleted "${task.desc}".`); else changed();
    }).open();
  }

  /** Moves a task to `iso` ('' removes its date). */
  setTaskDate(task, iso) {
    return this.editTask(task, line => withDate(line, iso), 'move');
  }

  // ---- Full Calendar access ----------------------------------------------

  fullCalendar() {
    const fc = this.app.plugins.plugins[FC_ID];
    if (!fc) throw new Error('Full Calendar Remastered is not enabled.');
    if (!fc.api || typeof fc.api.withToken !== 'function') {
      throw new Error('This version of Full Calendar Remastered has no plugin API.');
    }
    return fc;
  }

  // events:read and providers:read are required; settings:read (for the calendar's
  // first day of week) is optional and may be unticked in Full Calendar's dialog.
  calendarApi() {
    if (!this.apiPromise) {
      this.apiPromise = this.authorize().finally(() => { this.apiPromise = null; });
    }
    return this.apiPromise;
  }

  async authorize() {
    const fc = this.fullCalendar();
    const usable = api => {
      try {
        api.getCalendarSources();
        return true;
      } catch (e) {
        return false; // token from an older version, missing providers:read
      }
    };
    let api = this.settings.token ? fc.api.withToken(this.settings.token) : null;
    if (!api || !usable(api)) {
      if (this.silent) throw new Error('calendar access needs to be granted first');
      const token = await fc.api.requestAccess(
        this.manifest.id,
        'Read your calendar blocks and calendar list to build a weekly time log matched to Tasks. ' +
          'Settings access is optional (only used for the first day of the week).',
        ['events:read', 'providers:read', 'settings:read'],
      );
      if (!token) throw new Error('Calendar access was not granted.');
      this.settings.token = token;
      await this.saveSettings();
      api = fc.api.withToken(token);
      if (!api || !usable(api)) {
        throw new Error('Weekly Time Log needs "Read events" and "Read providers" access in Full Calendar.');
      }
    }
    return api;
  }

  async calendarSources() {
    const api = await this.calendarApi();
    const sources = api.getCalendarSources() || [];
    let firstDay = 0;
    try {
      firstDay = api.getSettings().firstDay ?? 0;
    } catch (e) {
      // settings:read not granted; fall back to Sunday
    }
    return { sources, firstDay };
  }

  /** 0 = Sunday, 1 = Monday; "Same as calendar" reads Full Calendar's setting. */
  async firstDay() {
    let first = this.settings.weekStart;
    if (first === 'calendar') first = (await this.calendarSources()).firstDay;
    return Number(first) || 0;
  }

  /**
   * Start of week number `week` in `year`. Monday weeks use ISO numbering;
   * other starts use "week 1 contains Jan 1" (US-style, e.g. Sunday weeks).
   */
  async weekNumberStart(year, week) {
    const first = await this.firstDay();
    if (first === 1) return moment(`${year}-W${String(week).padStart(2, '0')}-1`, 'GGGG-[W]WW-E');
    const jan1 = moment(`${year}-01-01`, 'YYYY-MM-DD');
    return jan1.subtract((jan1.day() - first + 7) % 7, 'days').add((week - 1) * 7, 'days');
  }

  /** The week containing `anchor` (default today), shifted by `offset` weeks. */
  async weekBounds(offset = 0, anchor = null) {
    const first = await this.firstDay();
    const day = (anchor ? moment(anchor) : moment()).startOf('day');
    const start = day.clone().subtract((day.day() - first + 7) % 7, 'days').add(offset * 7, 'days');
    return { start, end: start.clone().add(7, 'days') };
  }

  // ---- Data collection ----------------------------------------------------

  async collectBlocks(start, end) {
    const api = await this.calendarApi();
    const { sources } = await this.calendarSources();
    const names = new Map(sources.map(s => [s.id, s.name || s.id]));
    const wanted = new Set(sources.filter(src => this.calendarIncluded(src)).map(src => src.id));
    // What didn't make it in, per calendar, so nothing goes missing silently.
    const diag = new Map(sources.map(src => [src.id, {
      id: src.id, name: src.name || src.id, type: src.type, included: wanted.has(src.id),
      shown: 0, off: 0, allDay: [], rules: [], noTime: [],
    }]));
    const note = id => diag.get(id) || diag.set(id, { id, name: id, included: wanted.has(id), shown: 0, off: 0, allDay: [], rules: [], noTime: [] }).get(id);

    let events;
    try {
      events = api.getEvents({}, []);
    } catch (e) {
      throw new Error(`Calendar not ready yet (${e.message}). Open the calendar once, then refresh.`);
    }

    const s0 = start.valueOf();
    const e0 = end.valueOf();
    const blocks = [];
    const overridden = new Set(); // recurring instances replaced by a one-off edit

    // `occurrence`: the date of a repeating event's instance (they share one uid).
    // A key seen already is Full Calendar holding the event twice (see checkDuplicates): count it once.
    const seen = new Set();
    const add = (calendarId, ev, startM, endM, occurrence = null) => {
      const hours = Math.max(0, (endM.valueOf() - startM.valueOf()) / 36e5);
      if (!hours) return;
      const keys = blockKeys(calendarId, ev, startM, occurrence);
      if (seen.has(keys.key)) return;
      seen.add(keys.key);
      note(calendarId).shown++;
      const title = (ev.title || '').trim() || '(untitled)';
      blocks.push({
        ...keys,
        calendarId,
        calendar: names.get(calendarId) || calendarId,
        title,
        description: ev.description || '',
        explicitTags: [...new Set(findTags(`${title} ${ev.description || ''}`))],
        start: startM,
        end: endM,
        date: startM.format('YYYY-MM-DD'),
        hours,
      });
    };

    const weekStartIso = start.format('YYYY-MM-DD');
    const weekEndIso = end.format('YYYY-MM-DD');
    const recurring = [];
    for (const r of events) {
      const ev = (r.rawEvent && r.rawEvent.event) || {};
      const repeating = ev.type === 'rrule' || ev.type === 'recurring';
      const inWeek = !repeating && (r.startMillis != null
        ? r.startMillis >= s0 && r.startMillis < e0
        : ev.date >= weekStartIso && ev.date < weekEndIso);
      if (!wanted.has(r.calendarId)) {
        if (inWeek) note(r.calendarId).off++;
        if (repeating) recurring.push({ calendarId: r.calendarId, ev, off: true });
        continue;
      }
      if (ev.allDay || r.allDay) {
        if (inWeek) note(r.calendarId).allDay.push(ev.title || '(untitled)');
        if (repeating) recurring.push({ calendarId: r.calendarId, ev, allDay: true });
        continue;
      }
      if (repeating) {
        recurring.push({ calendarId: r.calendarId, ev });
        continue;
      }
      if (ev.recurringEventId) overridden.add(`${ev.recurringEventId}|${ev.date}`);
      if (!inWeek || r.startMillis == null) continue;
      add(r.calendarId, ev, moment(r.startMillis), moment(r.endMillis ?? r.startMillis + 36e5));
    }

    for (const { calendarId, ev, off, allDay } of recurring) {
      const rule = ev.type === 'rrule' ? parseRRule(ev.rrule) : fcRecurringToRule(ev);
      const first = ev.type === 'rrule' ? ev.startDate : ev.startRecur;
      const title = ev.title || '(untitled)';
      if (rule.unsupported && rule.unsupported.length) {
        // Only worth mentioning if it could still be running this week.
        const live = (!first || first < weekEndIso) && (!rule.until || rule.until >= weekStartIso);
        if (live && !off) note(calendarId).rules.push({ title, rule: rule.text || rule.unsupported.join(', ') });
        continue;
      }
      const skip = new Set(ev.skipDates || []);
      const dates = expandDates(rule, first, start, end).filter(d => !skip.has(d) && !overridden.has(`${ev.uid}|${d}`));
      if (off) { note(calendarId).off += dates.length; continue; }
      if (allDay) { for (const d of dates) note(calendarId).allDay.push(title); continue; }
      if (!ev.startTime) { if (dates.length) note(calendarId).noTime.push(title); continue; }
      for (const date of dates) {
        const startM = atTime(date, ev.startTime);
        let endM = ev.endTime ? atTime(date, ev.endTime) : startM.clone().add(1, 'hour');
        if (!endM.isAfter(startM)) endM.add(1, 'day');
        add(calendarId, ev, startM, endM, date);
      }
    }

    blocks.sort((a, b) => a.start.valueOf() - b.start.valueOf());
    return { blocks, calendars: [...diag.values()] };
  }

  /** Default: every calendar except Full Calendar's Tasks calendar; your switches win. */
  calendarIncluded(src) {
    const c = (this.settings.calendarChoices || {})[src.id];
    return c !== undefined ? !!c : src.type !== 'tasks';
  }

  /** tag (without #) -> number of uses across the vault. */
  collectVaultTags() {
    const counts = new Map();
    const mc = this.app.metadataCache;
    if (typeof mc.getTags === 'function') {
      for (const [t, n] of Object.entries(mc.getTags())) counts.set(t.replace(/^#/, ''), n);
    } else {
      for (const f of this.app.vault.getMarkdownFiles()) {
        for (const t of getAllTags(mc.getFileCache(f)) || []) bump(counts, t.replace(/^#/, ''), 1);
      }
    }
    for (const t of [...counts.keys()]) if (isPlanTag(t)) counts.delete(t);
    return counts;
  }

  async collectTasks(weekStartIso) {
    const tasks = [];
    for (const file of this.app.vault.getMarkdownFiles()) {
      const cache = this.app.metadataCache.getFileCache(file);
      const items = (cache && cache.listItems || []).filter(li => li.task !== undefined);
      if (!items.length) continue;
      const lines = (await this.app.vault.cachedRead(file)).split('\n');
      const seen = [];
      this.taskLines.set(file.path, seen); // to tell when one is reworded (followRenames)
      for (const li of items) {
        const t = parseTask(lines[li.position.start.line] || '', file.path, li.position.start.line);
        if (!t || !t.desc) continue;
        seen.push({ key: t.key, line: t.line });
        // Open tasks, plus tasks finished during/after this week (the work may predate the checkmark).
        if (t.done && !(t.doneDate && t.doneDate >= weekStartIso)) continue;
        tasks.push(t);
      }
    }
    return tasks;
  }

  // ---- Learning & scoring -------------------------------------------------

  /** Everything learned from confirmed labels. */
  buildModel() {
    const entries = Object.entries(this.settings.annotations).map(([key, a]) => ({
      ...a, key, tokens: uniqTokens(a.title), norm: norm(a.title),
    }));
    const tokenTags = new Map(); // word -> Map(tag -> times the word appeared in a block labeled with tag)
    const tokenCount = new Map();
    for (const a of entries) {
      for (const w of a.tokens) {
        bump(tokenCount, w, 1);
        if (!tokenTags.has(w)) tokenTags.set(w, new Map());
        for (const tg of a.tags || []) bump(tokenTags.get(w), tg, 1);
      }
    }
    return { entries, tokenTags, tokenCount };
  }

  /** How similar, previously labeled blocks were labeled. */
  historyVotes(block, bTokens, bNorm, model) {
    const v = { task: new Map(), tag: new Map(), none: 0, total: 0, n: 0 };
    for (const a of model.entries) {
      if (a.key === block.key || !a.tokens.length) continue;
      const sim = a.norm === bNorm ? 1 : similarity(bTokens, a.tokens);
      if (sim < HISTORY_SIM_MIN) continue;
      v.total += sim;
      v.n++;
      if (a.kind === 'none') v.none += sim;
      if (a.kind === 'task') bump(v.task, a.task, sim);
      if (a.kind === 'mix') for (const t of a.tasks || []) bump(v.task, t.key, sim);
      for (const tg of a.tags || []) bump(v.tag, tg, sim);
    }
    return v;
  }

  /** tag -> { p, why } */
  predictTags(block, bTokens, votes, vocab, model) {
    const out = new Map();
    const offer = (tag, p, why) => {
      const cur = out.get(tag);
      if (!cur || p > cur.p) out.set(tag, { p: Math.min(1, p), why });
    };
    for (const tg of block.explicitTags) offer(tg, 1, `#${tg} is in the event`);
    if (votes.total) {
      for (const [tg, w] of votes.tag) {
        offer(tg, w / votes.total, `you tagged ${plural(votes.n, 'similar block')} #${tg}`);
      }
    }
    for (const { tag, tokens: tt } of vocab) {
      if (!tt.length) continue;
      const cover = tt.filter(w => bTokens.some(x => sameWord(w, x))).length / tt.length;
      // Full matches on more specific tags (#meeting/advisor) edge out general ones (#meeting).
      if (cover >= 0.5) offer(tag, 0.8 * cover + (cover === 1 ? 0.03 * Math.min(3, tt.length - 1) : 0), `title matches #${tag}`);
    }
    for (const w of bTokens) {
      const n = model.tokenCount.get(w) || 0;
      if (n < 2) continue;
      for (const [tg, c] of model.tokenTags.get(w) || []) {
        offer(tg, 0.7 * (c / n), `"${w}" usually means #${tg} for you`);
      }
    }
    return out;
  }

  scoreBlocks(report) {
    const { blocks, tasks, start, end } = report;
    const weekStart = start.format('YYYY-MM-DD');
    const weekEnd = end.format('YYYY-MM-DD');
    const model = this.buildModel();

    for (const t of tasks) {
      t.descTokens = uniqTokens(t.desc);
      t.tagTokens = [...new Set(t.tags.flatMap(tokens))];
      t.norm = norm(t.desc);
    }
    // Every tag you use anywhere in the vault, plus task tags and tags from past labels.
    const counts = new Map(report.tagCounts || []);
    const byLower = new Map();
    const addTag = tg => { if (tg && !byLower.has(tg.toLowerCase())) byLower.set(tg.toLowerCase(), tg); };
    for (const t of tasks) t.tags.forEach(addTag);
    for (const a of model.entries) (a.tags || []).forEach(addTag);
    for (const tg of counts.keys()) addTag(tg);
    const countOf = tg => counts.get(tg) || counts.get(byLower.get(tg.toLowerCase())) || 0;
    report.tagVocab = [...byLower.values()].sort((a, b) => countOf(b) - countOf(a) || a.localeCompare(b));
    report.tagCount = countOf;
    const vocab = report.tagVocab.map(tag => ({ tag, tokens: uniqTokens(tag) }));

    // Rarity weighting: words shared by many tasks ("write") count less than distinctive ones ("intro").
    const df = new Map();
    for (const t of tasks) for (const w of new Set([...t.descTokens, ...t.tagTokens])) bump(df, w, 1);
    const weightCache = new Map();
    const weight = w => {
      if (!weightCache.has(w)) {
        let n = 0;
        for (const [k, c] of df) if (sameWord(k, w)) n = Math.max(n, c);
        weightCache.set(w, 1 / Math.max(1, n));
      }
      return weightCache.get(w);
    };

    for (const b of blocks) {
      const bTokens = uniqTokens(b.title);
      const bNorm = norm(b.title);
      const bWeights = bTokens.map(weight);
      const bTotal = bWeights.reduce((a, c) => a + c, 0);
      const votes = this.historyVotes(b, bTokens, bNorm, model);
      const tagP = this.predictTags(b, bTokens, votes, vocab, model);
      const candidates = [];
      const notFor = (this.settings.notFor || {})[b.key] || [];

      for (const t of tasks) {
        if (notFor.includes(t.key)) continue; // you said this block isn't for it
        const reasons = [];
        let text = 0;
        if (bNorm.length >= 4 && t.norm.length >= 4 && (bNorm.includes(t.norm) || t.norm.includes(bNorm))) {
          text = 1;
        } else if (bTotal > 0 && t.descTokens.length) {
          let got = 0;
          bTokens.forEach((w, i) => {
            if (t.descTokens.some(d => sameWord(d, w))) got += bWeights[i];
            else if (t.tagTokens.some(d => sameWord(d, w))) got += bWeights[i] * 0.5;
          });
          const tWeights = t.descTokens.map(weight);
          const tTotal = tWeights.reduce((a, c) => a + c, 0);
          let tGot = 0;
          t.descTokens.forEach((w, i) => { if (bTokens.some(d => sameWord(d, w))) tGot += tWeights[i]; });
          text = 0.6 * (got / bTotal) + 0.4 * (tTotal ? tGot / tTotal : 0);
        }
        if (text >= 0.9) reasons.push('title matches task');
        else if (text >= 0.2) reasons.push('similar wording');

        let tagBonus = 0;
        let tagWhy = null;
        for (const tg of t.tags) {
          const p = tagP.get(tg);
          if (p && 0.35 * p.p > tagBonus) { tagBonus = 0.35 * p.p; tagWhy = p.why; }
        }
        if (tagWhy) reasons.push(tagWhy);

        const histBonus = votes.total ? 0.6 * ((votes.task.get(t.key) || 0) / votes.total) : 0;
        if (histBonus) reasons.push(`you picked this for ${plural(votes.n, 'similar block')}`);

        if (text < 0.2 && !tagBonus && !histBonus) continue;

        let dateBonus = 0;
        if (t.scheduled === b.date) { dateBonus = 0.3; reasons.push('scheduled that day'); }
        else if (t.scheduled && t.scheduled >= weekStart && t.scheduled < weekEnd) { dateBonus = 0.15; reasons.push('scheduled this week'); }
        else if (t.due && t.due >= b.date) dateBonus = 0.05;
        if (!t.scheduled) reasons.push('not scheduled');
        if (t.done && t.doneDate && t.doneDate < b.date) dateBonus -= 0.3;

        candidates.push({ task: t, score: text + tagBonus + histBonus + dateBonus, reasons });
      }
      candidates.sort((x, y) => y.score - x.score || (y.task.scheduled ? 1 : 0) - (x.task.scheduled ? 1 : 0));

      const tagRank = [...tagP.entries()].map(([tag, v]) => ({ tag, ...v })).sort((x, y) => y.p - x.p);
      const best = candidates[0];
      let suggestion = null;
      if (votes.total && votes.none / votes.total >= NONE_MIN && (!best || best.score < 1)) {
        suggestion = { kind: 'none', score: votes.none / votes.total, reasons: [`you marked ${plural(votes.n, 'similar block')} as not task work`] };
      } else if (best && best.score >= this.settings.minScore) {
        suggestion = { kind: 'task', task: best.task, score: best.score, reasons: best.reasons };
      } else if (tagRank[0] && tagRank[0].p >= TAG_ONLY_MIN) {
        const sure = tagRank.filter(t => t.p >= TAG_ONLY_MIN);
        const tags = sure.map(t => t.tag)
          .filter(tg => !sure.some(o => o.tag.toLowerCase().startsWith(tg.toLowerCase() + '/')))
          .slice(0, 3);
        const why = [...new Set(sure.filter(t => tags.includes(t.tag)).map(t => t.why))];
        suggestion = { kind: 'tag', tags, score: tagRank[0].p, reasons: why };
      }

      b.candidates = candidates;
      b.tagRank = tagRank;
      b.suggestion = suggestion;
    }
  }

  /** Resolve each block to its confirmed label, else its suggestion. */
  assign(report) {
    const byKey = new Map(report.tasks.map(t => [t.key, t]));
    for (const b of report.blocks) {
      if (b.tracked) {
        // Tracked activities are life admin, not task work, and never need review.
        b.status = 'confirmed';
        b.choice = { kind: 'none' };
        b.tasks = [];
        b.task = null;
        b.tags = [];
        continue;
      }
      const a = this.resolveLabel(this.settings.annotations, b);
      if (a) {
        b.status = 'confirmed';
        // A task may have moved or been deleted since; keep the label anyway.
        const resolve = (key, desc, path, tags) => byKey.get(key) || { key, desc: desc || key, path, tags: tags || [], ghost: true };
        if (a.kind === 'task') {
          b.choice = { kind: 'task', task: resolve(a.task, a.taskDesc, a.taskPath, a.tags) };
        } else if (a.kind === 'mix') {
          b.choice = { kind: 'mix', tasks: (a.tasks || []).map(t => resolve(t.key, t.desc, t.path, t.tags)), tags: a.extraTags || [] };
        } else if (a.kind === 'tag') {
          b.choice = { kind: 'tag', tags: a.tags || [] };
        } else {
          b.choice = { kind: 'none' };
        }
      } else if (b.suggestion) {
        b.status = 'suggested';
        b.choice = b.suggestion;
      } else {
        b.status = 'open';
        b.choice = null;
      }
      const parts = choiceParts(b.choice);
      b.tasks = parts.tasks;
      b.task = parts.tasks[0] || null;
      b.tags = [...new Set([...parts.tasks.flatMap(t => t.tags), ...parts.tags])];
    }
    return report;
  }

  /**
   * The saved entry for a block in `map` (labels or areas). Entries found under an
   * older key (time-based, or from before an occurrence was moved) are moved to the
   * block's current key, so they keep following it.
   */
  resolveLabel(map, b) {
    if (!map) return undefined;
    if (map[b.key]) return map[b.key];
    let from = (b.altKeys || []).find(k => map[k]);
    if (!from && b.legacyPrefix) {
      // Newest wins if an old time-based key exists for several dates.
      from = Object.keys(map).filter(k => k.startsWith(b.legacyPrefix)).sort().pop();
    }
    if (!from) return undefined;
    map[b.key] = map[from];
    delete map[from];
    this.keysMigrated = true;
    return map[b.key];
  }

  rescore(report) {
    this.keysMigrated = false;
    this.scoreBlocks(report);
    this.assign(report);
    this.assignAreas(report);
    if (this.keysMigrated) this.saveSettings();
    return report;
  }

  // ---- Areas ---------------------------------------------------------------

  /**
   * Each block's area: what you confirmed, else a prediction from (strongest wins)
   * the area's #tags, similar blocks you sorted, words like "lunch"/"gym",
   * tags you usually sort into an area, and a default for task work.
   */
  assignAreas(report) {
    const areas = parseAreas(this.settings.areas);
    const names = new Map(areas.map(a => [a.name.toLowerCase(), a.name]));
    const entries = Object.entries(this.settings.areaLabels || {}).map(([key, e]) => ({
      key, ...e, tokens: uniqTokens(e.title), norm: norm(e.title),
    }));
    const tagAreas = new Map(); // tag -> Map(area -> count)
    for (const e of entries) {
      for (const tg of e.tags || []) {
        const k = tg.toLowerCase();
        if (!tagAreas.has(k)) tagAreas.set(k, new Map());
        bump(tagAreas.get(k), e.area, 1);
      }
    }
    const defaultArea = names.get((this.settings.defaultTaskArea || '').toLowerCase()) || null;

    for (const b of report.blocks) {
      if (b.tracked) {
        b.area = names.get((b.trackedArea || '').toLowerCase()) || null;
        b.areaStatus = 'confirmed';
        b.areaWhy = [];
        continue;
      }
      const confirmed = this.resolveLabel(this.settings.areaLabels, b);
      if (confirmed && names.has(confirmed.area.toLowerCase())) {
        b.area = names.get(confirmed.area.toLowerCase());
        b.areaStatus = 'confirmed';
        b.areaWhy = [];
        continue;
      }
      const votes = new Map();
      const offer = (area, p, why) => {
        const cur = votes.get(area);
        if (!cur || p > cur.p) votes.set(area, { p, why });
      };
      const bTokens = uniqTokens(b.title);
      const bNorm = norm(b.title);
      const lowerTags = b.tags.map(t => t.toLowerCase());

      for (const a of areas) {
        const tg = lowerTags.find(t => a.tags.some(x => t === x || t.startsWith(x + '/')));
        if (tg) offer(a.name, 0.95, `#${tg} is listed under ${a.name}`);
      }
      const hist = new Map();
      let total = 0;
      let n = 0;
      for (const e of entries) {
        if (e.key === b.key || !e.tokens.length) continue;
        const sim = e.norm === bNorm ? 1 : similarity(bTokens, e.tokens);
        if (sim < HISTORY_SIM_MIN) continue;
        total += sim;
        n++;
        bump(hist, e.area, sim);
      }
      for (const [area, w] of hist) offer(area, 0.9 * (w / total), `you put ${plural(n, 'similar block')} in ${area}`);
      for (const a of areas) {
        const hit = a.words.find(w => bTokens.some(x => sameWord(w, x)));
        if (hit) offer(a.name, 0.8, `"${hit}" sounds like ${a.name}`);
      }
      for (const t of lowerTags) {
        const counts = tagAreas.get(t);
        if (!counts) continue;
        const sum = [...counts.values()].reduce((x, y) => x + y, 0);
        for (const [area, c] of counts) offer(area, 0.75 * (c / sum), `#${t} is usually ${area} for you`);
      }
      if (!votes.size && defaultArea && (b.tasks.length || b.tags.length)) offer(defaultArea, 0.55, 'attached to a task');

      let best = null;
      for (const [area, v] of votes) if (names.has(area.toLowerCase()) && (!best || v.p > best.p)) best = { area, ...v };
      if (best && best.p >= 0.5) {
        b.area = names.get(best.area.toLowerCase());
        b.areaStatus = 'suggested';
        b.areaWhy = [best.why];
      } else {
        b.area = null;
        b.areaStatus = 'open';
        b.areaWhy = [];
      }
    }
    return report;
  }

  async setArea(report, block, area) {
    this.settings.areaLabels = this.settings.areaLabels || {};
    if (!area) delete this.settings.areaLabels[block.key];
    else this.settings.areaLabels[block.key] = { area, title: block.title, tags: block.tags };
    await this.saveSettings();
    this.assignAreas(report);
    this.refreshBlocks();
  }

  /** Sets the target { weekly, hours, by } for one value of a grouping (null removes it). */
  async setTarget(dimId, value, target) {
    const all = (this.settings.targets = { ...this.settings.targets });
    all[dimId] = { ...all[dimId] };
    if (target) all[dimId][value] = target; else delete all[dimId][value];
    await this.saveSettings();
    this.refreshBlocks();
  }

  /**
   * Adds `tag` to the blocks' labels and confirms them, or marks them "not task work"
   * (`tag` null). Returns a function that puts their labels back as they were.
   */
  async sortBlocks(blocks, tag) {
    const before = blocks.map(b => [b.key, this.settings.annotations[b.key]]);
    for (const b of blocks) {
      const { tasks, tags } = choiceParts(b.choice);
      this.settings.annotations[b.key] = labelEntry(b, tag ? makeChoice(tasks, [...new Set([...tags, tag])]) : { kind: 'none' });
    }
    await this.saveSettings();
    this.refreshViews();
    return async () => {
      for (const [k, a] of before) if (a) this.settings.annotations[k] = a; else delete this.settings.annotations[k];
      await this.saveSettings();
      this.refreshViews();
    };
  }

  async annotate(report, block, choice) {
    if (!choice) {
      delete this.settings.annotations[block.key];
    } else {
      this.settings.annotations[block.key] = labelEntry(block, choice);
    }
    await this.saveSettings();
    this.rescore(report);
    this.refreshBlocks();
  }

  async buildReport(offset = 0, anchor = null) {
    const { start, end } = await this.weekBounds(offset, anchor);
    const [{ blocks, calendars }, tasks] = await Promise.all([
      this.loggedBlocks(start, end),
      this.collectTasks(start.format('YYYY-MM-DD')),
    ]);
    return this.rescore({ start, end, blocks, tasks, calendars, tagCounts: this.collectVaultTags() });
  }

  /** Calendar blocks and tracked time between two days, each hour counted once. */
  async loggedBlocks(start, end) {
    const { blocks: calBlocks, calendars } = await this.collectBlocks(start, end);
    const imported = await this.loadImported();
    const tracked = this.trackedBlocks(start, end, imported.entries);
    // Time is counted once: where tracked time overlaps a calendar block, the
    // tracked activity wins and the block keeps only the rest of its hours.
    const blocks = [];
    for (const b of calBlocks) {
      let overlap = 0;
      for (const t of tracked) overlap += Math.max(0, Math.min(b.end, t.end) - Math.max(b.start, t.start));
      if (overlap) {
        b.trimmedHours = overlap / 36e5;
        b.hours = Math.max(0, b.hours - b.trimmedHours);
        if (b.hours < 1 / 60) continue;
      }
      blocks.push(b);
    }
    blocks.push(...tracked);
    blocks.sort((a, b) => a.start.valueOf() - b.start.valueOf());
    return { blocks, calendars };
  }

  /**
   * Time spent over the last `weeks` weeks, this one included: every block that's over,
   * labelled as in the weekly log (a week at a time), without "not task work". Read
   * from the calendar each time, so nothing here can go stale.
   */
  async buildHistory(weeks) {
    const { start: thisWeek, end } = await this.weekBounds(0);
    const start = thisWeek.clone().subtract((weeks - 1) * 7, 'days');
    const [{ blocks: all }, tasks] = await Promise.all([
      this.loggedBlocks(start, end),
      this.collectTasks(start.format('YYYY-MM-DD')),
    ]);
    const now = Date.now();
    const done = all.filter(b => b.end.valueOf() <= now);
    const tagCounts = this.collectVaultTags();
    const blocks = [];
    let migrated = false;
    for (const w = start.clone(); w.isBefore(end); w.add(7, 'days')) {
      const next = w.clone().add(7, 'days');
      const week = done.filter(b => !b.start.isBefore(w) && b.start.isBefore(next));
      if (!week.length) continue;
      const iso = w.format('YYYY-MM-DD');
      const report = { start: w.clone(), end: next, blocks: week, tasks: tasks.filter(t => !t.done || t.doneDate >= iso), tagCounts };
      this.keysMigrated = false;
      // Only blocks you haven't labelled need a guess; guessing is the slow part.
      const open = week.filter(b => !b.tracked && !this.resolveLabel(this.settings.annotations, b));
      if (open.length) this.scoreBlocks({ ...report, blocks: open });
      this.assign(report);
      migrated = migrated || this.keysMigrated;
      blocks.push(...week.filter(b => !isOther(b)));
      await new Promise(r => window.setTimeout(r, 0)); // a year is a lot of weeks: keep Obsidian responsive
    }
    if (migrated) this.saveSettings();
    return { start, end, thisWeek, blocks };
  }

  // ---- Colours -------------------------------------------------------------

  /**
   * Colour slots for a dimension, keyed by category. Colour follows the category,
   * not this week's ranking: grouping values use their order in settings;
   * tags/calendars/tasks keep the slot they were first given (stored in the data
   * file), and when all 8 are taken the least recently seen one is reused.
   */
  colorsFor(report, dim) {
    if (!dim || dim.id === 'none') return null;
    const slots = new Map();
    const custom = new Map();
    if (dim.id === 'area') {
      // Areas take palette colours in their listed order: consecutive slots are the
      // validated neighbour pairs, so a stack of areas stays easy to tell apart.
      parseAreas(this.settings.areas).forEach((a, i) => slots.set(a.name, i + 1));
      return { dim, slots, custom };
    }
    const theme = typeof document !== 'undefined' && document.body.classList.contains('theme-dark') ? 'dark' : 'light';
    if (dim.group) {
      const values = dim.group.pattern ? patternValues(this.collectVaultTags().keys(), dim.group.pattern) : dim.group.values;
      for (const v of values) {
        const c = v.aliases.map(a => this.tagColor(a)).find(Boolean);
        if (c) custom.set(v.name, c);
      }
      // Values without a tag colour take palette colours, in settings order, each the
      // free one furthest from what's already used. Deterministic, so colours stay put.
      const onScreen = [...custom.values()];
      let free = [...Array(SLOTS).keys()].map(i => i + 1);
      for (const v of values) {
        if (custom.has(v.name) || !free.length) continue;
        const n = furthestSlot(free, onScreen, theme);
        slots.set(v.name, n);
        onScreen.push(SLOT_HEX[theme][n - 1]);
        free = free.filter(x => x !== n);
      }
      return { dim, slots, custom };
    }
    if (dim.id === 'tag') {
      for (const b of report.blocks) for (const c of blockCategories(b, dim)) {
        if (c.key !== '~' && !custom.has(c.key)) {
          const col = this.tagColor(c.key);
          if (col) custom.set(c.key, col);
        }
      }
    }
    const hours = new Map();
    // Palette slots only for categories without a colour of their own.
    for (const b of report.blocks) for (const c of blockCategories(b, dim)) if (c.key !== '~' && !custom.has(c.key)) bump(hours, c.key, b.hours * c.share);
    const onScreen = [...custom.values()];
    const all = (this.settings.colors = this.settings.colors || {});
    const store = (all[dim.id] = all[dim.id] || {});
    const week = report.start.format('YYYY-MM-DD');
    let changed = false;
    for (const key of [...hours.keys()].sort((a, b) => hours.get(b) - hours.get(a))) {
      if (!store[key]) {
        const used = new Set(Object.values(store).map(e => e.slot));
        const free = [...Array(SLOTS).keys()].map(i => i + 1).filter(n => !used.has(n));
        // The free palette colour furthest from your tag colours and the others shown.
        let slot = free.length ? furthestSlot(free, onScreen, theme) : undefined;
        if (!slot) {
          const victim = Object.entries(store)
            .filter(([k]) => !hours.has(k))
            .sort((a, b) => a[1].seen.localeCompare(b[1].seen))[0];
          if (!victim) continue; // more than 8 categories this week: the rest fold into "Other"
          slot = victim[1].slot;
          delete store[victim[0]];
        }
        store[key] = { slot, seen: week };
        changed = true;
        onScreen.push(SLOT_HEX[theme][slot - 1]);
      } else if (store[key].seen < week) {
        store[key].seen = week;
        changed = true;
      }
      slots.set(key, store[key].slot);
    }
    if (changed) this.saveSettings();
    return { dim, slots, custom };
  }

  /**
   * The colour a tag already shows in this vault (Colored Tags plugin, CSS snippets,
   * themes), read from a hidden tag pill; null if it only has the theme's default.
   */
  tagColor(tag) {
    if (!this.settings.useTagColors || typeof document === 'undefined') return null;
    if (!this.probeHost) {
      this.probeHost = document.body.createDiv({ cls: 'markdown-preview-view markdown-rendered wtl-probe' });
    }
    const read = t => {
      const a = this.probeHost.createEl('a', { cls: 'tag', text: `#${t}`, href: `#${t}` });
      const cs = getComputedStyle(a);
      const out = [cs.backgroundColor, cs.color];
      a.remove();
      return out;
    };
    if (!this.tagBaseline) this.tagBaseline = read('wtl-probe-no-such-tag');
    this.tagColorCache = this.tagColorCache || new Map();
    if (this.tagColorCache.has(tag)) return this.tagColorCache.get(tag);
    let best = null;
    for (const t of [tag, tag.toLowerCase()]) {
      const [bg, fg] = read(t);
      // Use whichever of pill background / text differs from the default and is most colourful.
      let bestChroma = 0.12;
      for (const [c, base] of [[bg, this.tagBaseline[0]], [fg, this.tagBaseline[1]]]) {
        if (c === base) continue;
        const m = c.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)(?:,\s*([\d.]+))?\)/);
        if (!m || (m[4] !== undefined && Number(m[4]) === 0)) continue;
        const [r, g, b] = [m[1], m[2], m[3]].map(Number);
        const chroma = (Math.max(r, g, b) - Math.min(r, g, b)) / 255;
        if (chroma > bestChroma) { bestChroma = chroma; best = `rgb(${r}, ${g}, ${b})`; }
      }
      if (best) break;
    }
    this.tagColorCache.set(tag, best);
    return best;
  }

  // ---- Export --------------------------------------------------------------

  toCsv(report) {
    const groups = tagGroupsOf(this.settings);
    const header = ['week_start', 'date', 'weekday', 'start', 'end', 'hours', 'block', 'calendar',
      'area', 'area_status', 'label', 'task', 'task_file', 'tags', ...groups.map(g => g.name.toLowerCase()),
      'task_scheduled', 'task_due', 'task_done', 'status', 'confidence', 'why'];
    const rows = report.blocks.map(b => {
      // Several tasks: '; '-separated, in the same order in every task_* column.
      const ts = b.tasks || [];
      const col = f => (ts.some(t => f(t)) ? ts.map(f).join('; ') : '');
      return [
        report.start.format('YYYY-MM-DD'), b.date, b.start.format('ddd'),
        b.start.format('HH:mm'), b.end.format('HH:mm'), b.hours.toFixed(2), b.title, b.calendar,
        b.area || '', b.area ? b.areaStatus : '', b.choice ? b.choice.kind : '', col(t => t.desc), col(t => t.path || ''), b.tags.map(x => '#' + x).join(' '),
        ...groups.map(g => tagValue(b.tags, g) || ''),
        col(t => t.scheduled || ''), col(t => t.due || ''), col(t => (t.done ? 'yes' : 'no')),
        b.status,
        b.status === 'suggested' && b.choice.score != null ? Math.min(1, b.choice.score).toFixed(2) : '',
        b.status === 'suggested' ? (b.choice.reasons || []).join('; ') : '',
      ];
    });
    return [header, ...rows].map(r => r.map(csvCell).join(',')).join('\n') + '\n';
  }

  csvPath(start) {
    const folder = normalizePath(this.settings.exportFolder || 'Time Logs');
    return { folder, path: normalizePath(`${folder}/Time Log ${start.format('YYYY-MM-DD')}.csv`) };
  }

  /** Writes the week's CSV; skips the write when nothing changed. */
  async exportCsv(report, { quiet = false } = {}) {
    const { folder, path } = this.csvPath(report.start);
    if (!this.app.vault.getAbstractFileByPath(folder)) await this.app.vault.createFolder(folder);
    const csv = this.toCsv(report);
    const existing = this.app.vault.getAbstractFileByPath(path);
    let changed = true;
    if (existing instanceof TFile) {
      changed = (await this.app.vault.read(existing)) !== csv;
      if (changed) await this.app.vault.modify(existing, csv);
    } else {
      await this.app.vault.create(path, csv);
    }
    if (!quiet) {
      const pending = report.blocks.filter(needsReview).length;
      new Notice(`Time log ${changed ? 'exported' : 'already up to date'}: ${path}` +
        (pending ? ` (${plural(pending, 'block')} not yet reviewed)` : ''));
    }
    return { path, changed };
  }
};

// ---------------------------------------------------------------------------
// Typed label picker: suggestions while you type, or create a new tag

/** Everything one block can be labeled with; its own suggestions first. */
function labelItems(report, b) {
  const items = [];
  const seen = new Set();
  const push = (choice, extra = {}) => {
    const v = choiceValue(choice);
    if (seen.has(v)) return;
    seen.add(v);
    items.push({ choice, ...extra });
  };
  if (b.suggestion) push(b.suggestion, { suggested: true, reasons: b.suggestion.reasons });
  for (const c of b.candidates.slice(0, 5)) push({ kind: 'task', task: c.task }, { likely: true, reasons: c.reasons });
  for (const t of b.tagRank.slice(0, 3)) push({ kind: 'tag', tags: [t.tag] }, { likely: true, reasons: [t.why] });
  // Tasks planned for that day are likely even when the title doesn't match.
  for (const t of report.tasks.filter(t => t.scheduled === b.date).slice(0, 3)) {
    push({ kind: 'task', task: t }, { likely: true, reasons: ['scheduled that day'] });
  }
  push({ kind: 'none' }, { likely: true });
  for (const t of report.tasks) push({ kind: 'task', task: t });
  for (const tg of report.tagVocab) push({ kind: 'tag', tags: [tg] }, { count: report.tagCount ? report.tagCount(tg) : 0 });
  return items;
}

function itemSearchText(it) {
  const c = it.choice;
  if (c.kind === 'task') return c.task.desc; // by name only, so "#meeting" never matches a task
  if (c.kind === 'tag') return c.tags.join(' ');
  return 'Not task work';
}

/** "Grant reporting" -> "grant_reporting"; Obsidian tags can't contain spaces. */
function normalizeTag(text) {
  return text.trim().replace(/^#+/, '').replace(/\s+/g, '_').replace(/[^\p{L}\p{N}_/-]/gu, '');
}

/**
 * Pure ranking, separate from the UI so it is easy to test. `picked` holds the
 * chips already in the field: they're left out, and "Use …" saves them.
 */
function rankLabels(items, query, picked = { tasks: [], tags: [] }) {
  const q = query.trim();
  const pickedTasks = new Set(picked.tasks.map(t => t.key));
  const pickedTags = new Set(picked.tags.map(t => t.toLowerCase()));
  const any = picked.tasks.length + picked.tags.length > 0;
  const pool = items.filter(i => {
    const c = i.choice;
    if (c.kind === 'task') return !pickedTasks.has(c.task.key);
    if (c.kind === 'tag') return c.tags.length === 1 ? !pickedTags.has(c.tags[0].toLowerCase()) : !any;
    return !any; // "not task work" and multi-part suggestions only on an empty field
  });

  let out;
  if (!q) {
    out = pool.filter(i => i.suggested || i.likely);
  } else {
    const wantsTag = q.startsWith('#');
    const qq = q.replace(/^#+/, '').toLowerCase();
    const fuzzy = prepareFuzzySearch(qq);
    const hits = [];
    for (const it of pool) {
      if (wantsTag && it.choice.kind !== 'tag') continue;
      const text = itemSearchText(it).toLowerCase();
      const f = fuzzy(text);
      if (!f) continue;
      // What you typed decides; suggestions and usage only break ties.
      let score = f.score;
      if (text === qq) score += 4;
      else if (text.startsWith(qq)) score += 3;
      else if (text.split(/[\s/_-]+/).some(w => w.startsWith(qq))) score += 2;
      else if (text.includes(qq)) score += 1;
      score += (it.suggested ? 0.3 : it.likely ? 0.15 : 0) + (it.count ? Math.min(0.3, Math.log10(1 + it.count) / 6) : 0);
      hits.push({ it, score });
    }
    hits.sort((a, b) => b.score - a.score);
    out = hits.map(h => h.it).slice(0, 30);
    const tag = normalizeTag(q);
    const exists = items.some(i => i.choice.kind === 'tag' && i.choice.tags.length === 1 && i.choice.tags[0].toLowerCase() === tag.toLowerCase());
    if (tag && !exists && !pickedTags.has(tag.toLowerCase())) {
      const create = { choice: { kind: 'tag', tags: [tag] }, create: true };
      // A leading "#" means "this is a tag": offer creating it first, unless an existing tag matches.
      const tagHit = out.some(i => i.choice.kind === 'tag');
      if (!out.length || (q.startsWith('#') && !tagHit)) out.unshift(create); else out.push(create);
    }
  }
  // Save what's picked: first when nothing is being typed (Enter saves), last otherwise.
  if (any) {
    const use = { choice: makeChoice(picked.tasks, picked.tags), commit: true };
    if (q) out.push(use); else out.unshift(use);
  }
  return out;
}

/**
 * Label field: tasks and tags you pick become chips; nothing is saved until
 * "Use …" (Enter on an empty field). Backspace removes the last chip.
 * `replaceable`: the starting chips are only a suggestion, so the first pick replaces them.
 */
class LabelPicker {
  constructor(app, parent, items, initial, onCommit, { placeholder = 'Add a task or #tag…', replaceable = false } = {}) {
    this.items = items;
    this.initial = initial;
    this.onCommit = onCommit;
    this.replaceable = replaceable;
    this.wrap = parent.createDiv({ cls: 'wtl-picker-wrap' });
    this.el = this.wrap.createDiv({ cls: 'wtl-picker' });
    this.chipsEl = this.el.createSpan({ cls: 'wtl-chips' });
    this.input = this.el.createEl('input', { type: 'text', cls: 'wtl-picker-input', attr: { placeholder, spellcheck: 'false' } });
    // Shown while there are unsaved changes; nothing is ever dropped silently.
    this.saveBtn = this.wrap.createEl('button', { cls: 'wtl-picker-save mod-cta', text: '✓' });
    this.saveBtn.setAttr('aria-label', 'Save label (Enter on an empty field)');
    this.saveBtn.onclick = e => { e.stopPropagation(); this.commit(makeChoice(this.tasks, this.tags)); };
    this.reset();
    this.suggest = new LabelSuggest(app, this.input, this);
    this.input.addEventListener('keydown', e => {
      if (e.key === 'Backspace' && !this.input.value && (this.tasks.length || this.tags.length)) {
        e.preventDefault();
        if (this.tags.length) this.tags.pop(); else this.tasks.pop();
        this.untouched = false;
        this.changed();
      } else if (e.key === 'Escape' && this.isDirty()) {
        e.preventDefault();
        e.stopPropagation();
        this.input.value = '';
        this.reset();
      } else if (e.key === 'Enter' && !this.suggest.isOpen) {
        // The list is closed: Enter still does the obvious thing.
        e.preventDefault();
        if (this.input.value.trim()) {
          const best = this.suggest.getSuggestions(this.input.value).find(i => !i.commit);
          if (best && best.choice.kind !== 'none') this.add(best.choice);
        } else if (this.isDirty()) {
          this.commit(makeChoice(this.tasks, this.tags));
        }
      }
    });
    this.el.addEventListener('click', () => this.input.focus());
  }

  isDirty() {
    if (this.input.value.trim()) return true;
    if (this.untouched) return false;
    const now = makeChoice(this.tasks, this.tags);
    return choiceValue(now) !== choiceValue(this.initial);
  }

  reset() {
    const p = choiceParts(this.initial);
    this.tasks = [...p.tasks];
    this.tags = [...p.tags];
    this.untouched = true;
    this.renderChips();
  }

  renderChips() {
    this.chipsEl.empty();
    this.wrap.toggleClass('is-dirty', !this.untouched && choiceValue(makeChoice(this.tasks, this.tags)) !== choiceValue(this.initial));
    this.el.toggleClass('is-pending', this.replaceable && this.untouched && !!(this.tasks.length || this.tags.length));
    const chip = (text, cls, onRemove) => {
      const c = this.chipsEl.createSpan({ cls: `wtl-chip ${cls}` });
      c.createSpan({ text });
      const x = c.createSpan({ cls: 'wtl-chip-x', text: '×' });
      x.setAttr('aria-label', 'Remove');
      x.onclick = e => { e.stopPropagation(); onRemove(); this.untouched = false; this.changed(); };
    };
    for (const t of this.tasks) chip(t.desc, 'is-task', () => { this.tasks = this.tasks.filter(x => x !== t); });
    for (const tg of this.tags) chip(`#${tg}`, 'is-tag', () => { this.tags = this.tags.filter(x => x !== tg); });
  }

  changed() {
    this.renderChips();
    this.input.focus();
    this.input.dispatchEvent(new Event('input'));
  }

  add(choice) {
    if (this.replaceable && this.untouched) { this.tasks = []; this.tags = []; }
    this.untouched = false;
    const p = choiceParts(choice);
    for (const t of p.tasks) if (!this.tasks.some(x => x.key === t.key)) this.tasks.push(t);
    for (const tg of p.tags) if (!this.tags.some(x => x.toLowerCase() === tg.toLowerCase())) this.tags.push(tg);
    this.input.value = '';
    this.changed();
  }

  commit(choice) {
    this.suggest.close();
    this.onCommit(choice);
  }
}

class LabelSuggest extends AbstractInputSuggest {
  constructor(app, inputEl, picker) {
    super(app, inputEl);
    this.picker = picker;
    this.limit = 40;
    // Show suggestions as soon as the field is focused.
    inputEl.addEventListener('focus', () => inputEl.dispatchEvent(new Event('input')));
  }

  open() {
    super.open();
    this.isOpen = true;
  }

  close() {
    super.close();
    this.isOpen = false;
  }

  getSuggestions(query) {
    const p = this.picker;
    // Untouched suggestion chips are about to be replaced, so don't treat them as picked.
    const picked = p.replaceable && p.untouched ? { tasks: [], tags: [] } : { tasks: p.tasks, tags: p.tags };
    return rankLabels(p.items, query, picked);
  }

  renderSuggestion(it, el) {
    el.addClass('wtl-suggest-item');
    const top = el.createDiv({ cls: 'wtl-suggest-top' });
    const c = it.choice;
    if (it.commit) {
      top.createSpan({ cls: 'wtl-suggest-use', text: `Use: ${choiceLabel(c)}` });
      top.createSpan({ cls: 'wtl-review-meta', text: '  Enter' });
    } else if (it.create) {
      top.createSpan({ text: `Create #${c.tags[0]}` });
    } else if (c.kind === 'task') {
      top.createSpan({ text: c.task.desc });
      const meta = [];
      if (c.task.tags.length) meta.push(hashes(c.task.tags));
      if (c.task.scheduled) meta.push(`⏳ ${c.task.scheduled}`);
      if (meta.length) top.createSpan({ cls: 'wtl-review-meta', text: '  ' + meta.join('  ') });
    } else if (c.kind === 'tag') {
      top.createSpan({ text: hashes(c.tags) });
      if (it.count) top.createSpan({ cls: 'wtl-review-meta', text: `  used ${it.count}×` });
    } else {
      top.createSpan({ text: 'Not task work' });
    }
    if (it.suggested) top.createSpan({ cls: 'wtl-badge wtl-badge-suggested', text: 'suggested' });
    if (it.reasons && it.reasons.length) el.createDiv({ cls: 'wtl-review-why', text: it.reasons.join(' · ') });
  }

  selectSuggestion(it) {
    if (it.commit) return this.picker.commit(it.choice);
    if (it.choice.kind === 'none') return this.picker.commit(it.choice);
    // Tasks and tags stack as chips; "Use …" saves.
    this.picker.add(it.choice);
  }
}

// ---------------------------------------------------------------------------
// View

class TimeLogView extends ItemView {
  constructor(leaf, plugin) {
    super(leaf);
    this.plugin = plugin;
    this.offset = 0;
    this.report = null;
  }

  getViewType() { return VIEW_TYPE; }
  getDisplayText() { return 'Weekly time log'; }
  getIcon() { return 'clock'; }

  async onOpen() {
    this.contentEl.addClass('wtl-view');
    await this.refresh();
  }

  /** True while a label field in this view has focus (or unsaved chips). */
  editing() {
    const a = document.activeElement;
    return !!(a && this.contentEl.contains(a) && a.closest('.wtl-picker-wrap'))
      || !!this.contentEl.querySelector('.wtl-picker-wrap.is-dirty');
  }

  /** Background redraws (theme/colour changes, other views) wait until you're done editing. */
  deferIfEditing(fn) {
    if (!this.editing()) return false;
    this.deferred = fn;
    if (!this.deferWatch) {
      this.deferWatch = true;
      this.registerDomEvent(this.contentEl, 'focusout', () => window.setTimeout(() => {
        if (this.deferred && !this.editing()) { const f = this.deferred; this.deferred = null; f(); }
      }, 50));
    }
    return true;
  }

  async refresh(force = false) {
    if (!force && this.deferIfEditing(() => this.refresh(true))) return;
    const root = this.contentEl;
    root.empty();
    this.renderNav(root, null);
    root.createDiv({ cls: 'wtl-muted', text: 'Loading…' });
    try {
      this.report = await this.plugin.buildReport(this.offset);
      this.render();
    } catch (e) {
      console.error(e);
      root.empty();
      this.renderNav(root, null);
      root.createDiv({ cls: 'wtl-error', text: e.message });
    }
  }

  rerender(force = false) {
    if (!force && this.deferIfEditing(() => this.rerender(true))) return;
    const top = this.contentEl.scrollTop;
    this.render();
    this.contentEl.scrollTop = top;
  }

  review() {
    this.plugin.openReview(this.report, () => this.rerender(true));
  }

  /** Re-save the CSV a moment after the last edit in the table. */
  scheduleSave() {
    window.clearTimeout(this.saveTimer);
    const report = this.report;
    this.saveTimer = window.setTimeout(() => this.plugin.autoSave(report), 2000);
  }

  async acceptAll() {
    // Snapshot first: each confirmation re-scores the rest of the week.
    const pending = this.report.blocks.filter(b => b.status === 'suggested').map(b => [b, b.suggestion, b.areaStatus === 'suggested' ? b.area : null]);
    for (const [b, s, area] of pending) {
      await this.plugin.annotate(this.report, b, s);
      if (area) await this.plugin.setArea(this.report, b, area);
    }
    new Notice(`Confirmed ${plural(pending.length, 'suggestion')}.`);
    this.rerender(true);
    this.scheduleSave();
  }

  renderNav(root, report) {
    const nav = root.createDiv({ cls: 'wtl-nav' });
    const btn = (text, onClick, cls) => {
      const b = nav.createEl('button', { text, cls });
      b.onclick = onClick;
      return b;
    };
    btn('‹', () => { this.offset--; this.refresh(); }).setAttr('aria-label', 'Previous week');
    nav.createDiv({
      cls: 'wtl-title',
      text: report ? `${report.start.format('MMM D')} – ${report.end.clone().subtract(1, 'day').format('MMM D, YYYY')}` : 'Weekly time log',
    });
    btn('›', () => { this.offset++; this.refresh(); }).setAttr('aria-label', 'Next week');
    nav.createDiv({ cls: 'wtl-spacer' });
    if (this.offset !== 0) btn('This week', () => { this.offset = 0; this.refresh(); });
    btn('Projects', () => new ProjectsModal(this.app, this.plugin).open()).setAttr('aria-label', 'Time on each project, over many weeks');
    btn('Refresh', () => this.refresh());
    if (report) {
      const pending = report.blocks.filter(needsReview).length;
      if (pending) btn(`Review ${pending}`, () => this.review(), 'mod-cta');
      btn('Export CSV', () => this.plugin.exportCsv(report));
    }
  }

  render() {
    const report = this.report;
    const root = this.contentEl;
    root.empty();
    this.renderNav(root, report);

    const sum = bs => bs.reduce((a, b) => a + b.hours, 0);
    const total = sum(report.blocks);
    const confirmed = report.blocks.filter(b => b.status === 'confirmed');
    const suggested = report.blocks.filter(b => b.status === 'suggested');
    const open = report.blocks.filter(b => b.status === 'open');

    const tiles = root.createDiv({ cls: 'wtl-tiles' });
    const tile = (label, value, sub) => {
      const t = tiles.createDiv({ cls: 'wtl-tile' });
      t.createDiv({ cls: 'wtl-tile-label', text: label });
      t.createDiv({ cls: 'wtl-tile-value', text: value });
      if (sub) t.createDiv({ cls: 'wtl-tile-sub', text: sub });
      return t;
    };
    tile('Total logged', `${fmtHours(total)} h`, plural(report.blocks.length, 'block'));
    tile('Confirmed', `${fmtHours(sum(confirmed))} h`, total ? `${Math.round((sum(confirmed) / total) * 100)}% of time` : '—');
    const toReview = report.blocks.filter(needsReview).length;
    const rev = tile('To review', String(toReview),
      `${suggested.length} suggested · ${open.length} unattached`);
    if (toReview) {
      rev.addClass('is-clickable');
      rev.onclick = () => this.review();
    }
    if (skippedCount(report)) {
      renderSkippedLink(root.createDiv({ cls: 'wtl-skipped-line' }), this.plugin, report, () => this.refresh(true));
    }

    if (!report.blocks.length) {
      root.createDiv({
        cls: 'wtl-muted',
        text: this.plugin.calendarSettled()
          ? 'No timed calendar blocks this week. Check the calendars selected in settings.'
          : 'Waiting for your calendar to load…',
      });
      return;
    }

    this.tooltip = root.createDiv({ cls: 'wtl-tooltip' });
    const charts = root.createDiv({ cls: 'wtl-charts' });
    this.renderGrouped(charts.createDiv({ cls: 'wtl-card wtl-card-wide' }), report);
    this.renderByDay(charts.createDiv({ cls: 'wtl-card' }), report);
    this.renderTimelineCard(charts.createDiv({ cls: 'wtl-card wtl-card-wide' }), report);
    this.renderTable(root.createDiv({ cls: 'wtl-card' }), report);
  }

  hover(el, text) {
    el.addEventListener('mousemove', e => {
      this.tooltip.setText(text);
      this.tooltip.addClass('is-visible');
      const r = this.contentEl.getBoundingClientRect();
      this.tooltip.style.left = `${e.clientX - r.left + this.contentEl.scrollLeft + 12}px`;
      this.tooltip.style.top = `${e.clientY - r.top + this.contentEl.scrollTop + 12}px`;
    });
    el.addEventListener('mouseleave', () => this.tooltip.removeClass('is-visible'));
  }

  renderGrouped(card, report) {
    const dim = findDimension(this.plugin.settings, this.plugin.settings.view);
    const head = card.createDiv({ cls: 'wtl-card-head' });
    head.createEl('h4', { text: `Hours by ${dim.label.toLowerCase()}` });
    const seg = head.createDiv({ cls: 'wtl-seg' });
    for (const d of dimensions(this.plugin.settings)) {
      const b = seg.createEl('button', { text: d.label, cls: d.id === dim.id ? 'is-active' : '' });
      b.onclick = async () => {
        this.plugin.settings.view = d.id;
        await this.plugin.saveSettings();
        this.rerender(true);
      };
    }
    if (dim.id === 'tag' && report.blocks.some(b => b.tags.length > 1)) {
      const total = report.blocks.reduce((a, b) => a + b.hours, 0);
      card.createDiv({ cls: 'wtl-muted', text: `Blocks with several tags count under each tag, so this view adds up to more than the ${fmtHours(total)} h total.` });
    }
    if (!parseTagGroups(this.plugin.settings.tagGroups).length) {
      card.createDiv({ cls: 'wtl-muted', text: 'Tip: define groupings like Project or Role in settings to roll tags up.' });
    }
    // Groups start expanded; remember what you collapse while the view is open.
    this.collapsed = this.collapsed || new Set();
    renderTree(card, buildTree(report.blocks, dim), {
      isOpen: k => !this.collapsed.has(`${dim.id}|${k}`),
      toggle: k => {
        const key = `${dim.id}|${k}`;
        if (this.collapsed.has(key)) this.collapsed.delete(key); else this.collapsed.add(key);
      },
      tip: (el, text) => this.hover(el, text),
      openTask: t => this.plugin.openTask(t),
    });
  }

  currentColors(report) {
    // Daily views always show areas: a handful of colours, and every hour counts.
    return this.plugin.colorsFor(report, findDimension(this.plugin.settings, 'area'));
  }

  renderByDay(card, report) {
    const color = this.currentColors(report);
    card.createEl('h4', { text: `Hours by day${color ? `, by ${color.dim.label.toLowerCase()}` : ''}` });
    renderDays(card, report, (el, text) => this.hover(el, text), color);
  }

  renderTimelineCard(card, report) {
    card.createEl('h4', { text: 'When you worked' });
    renderTimeline(card, report, (el, text) => this.hover(el, text), this.currentColors(report));
    this.timelineBreakdown = this.timelineBreakdown || {};
    renderBreakdown(card, report, this.plugin.settings, this.timelineBreakdown, {
      colorsFor: d => this.plugin.colorsFor(report, d),
      tip: (el, text) => this.hover(el, text),
      openTask: t => this.plugin.openTask(t),
    });
  }

  renderTable(card, report) {
    const head = card.createDiv({ cls: 'wtl-card-head' });
    head.createEl('h4', { text: 'Blocks' });
    if (report.blocks.some(b => b.status === 'suggested')) {
      const b = head.createEl('button', { text: 'Accept all suggestions' });
      b.onclick = () => this.acceptAll();
    }
    card.createDiv({ cls: 'wtl-muted', text: 'Type a task or #tag in Label (new tags are fine), or ✓ to accept the suggestion. Suggestions learn from what you confirm.' });
    const wrap = card.createDiv({ cls: 'wtl-table-wrap' });
    const table = wrap.createEl('table', { cls: 'wtl-table' });
    const tr0 = table.createEl('thead').createEl('tr');
    for (const h of ['Day', 'Time', 'Block', 'Hours', 'Area', 'Label', 'Status']) tr0.createEl('th', { text: h });
    const areaNames = parseAreas(this.plugin.settings.areas).map(a => a.name);
    const body = table.createEl('tbody');

    for (const b of report.blocks) {
      const tr = body.createEl('tr');
      tr.createEl('td', { text: b.start.format('ddd D') });
      tr.createEl('td', { text: `${b.start.format('h:mm')}–${b.end.format('h:mma')}` });
      tr.createEl('td', { text: b.title });
      tr.createEl('td', { text: fmtHours(b.hours), cls: 'wtl-num' });

      // Area: a short fixed list, so a plain dropdown. Suggested areas show in italics.
      const ac = tr.createEl('td', { cls: 'wtl-area-cell' });
      const sel = ac.createEl('select', { cls: 'dropdown wtl-area-select' + (b.areaStatus === 'confirmed' ? '' : ' is-pending') });
      sel.createEl('option', { text: 'Unsorted', value: '' });
      for (const n of areaNames) sel.createEl('option', { text: n, value: n });
      sel.value = b.area || '';
      if (b.areaWhy && b.areaWhy.length) sel.setAttr('aria-label', `Suggested: ${b.areaWhy.join('; ')}`);
      sel.onchange = async () => {
        await this.plugin.setArea(report, b, sel.value || null);
        this.rerender(true);
        this.scheduleSave();
      };

      const cell = tr.createEl('td', { cls: 'wtl-label-cell' });
      new LabelPicker(this.app, cell, labelItems(report, b), b.choice, async choice => {
        await this.plugin.annotate(report, b, choice);
        this.rerender(true);
        this.scheduleSave();
      }, { placeholder: b.choice ? '' : 'Add a task or #tag…', replaceable: b.status !== 'confirmed' });
      if (b.status === 'confirmed' && b.suggestion && choiceValue(b.suggestion) !== choiceValue(b.choice)) {
        const reset = cell.createEl('button', { cls: 'wtl-accept clickable-icon', text: '↺' });
        reset.setAttr('aria-label', `Forget my label (suggestion: ${choiceLabel(b.suggestion)})`);
        reset.onclick = async () => {
          await this.plugin.annotate(report, b, null);
          this.rerender(true);
          this.scheduleSave();
        };
      }

      const st = tr.createEl('td', { cls: 'wtl-status' });
      const badge = st.createSpan({ cls: `wtl-badge wtl-badge-${b.status}`, text: b.status === 'open' ? 'unattached' : b.status });
      if (b.status === 'suggested') {
        badge.setAttr('aria-label', (b.choice.reasons || []).join('\n'));
        const ok = st.createEl('button', { cls: 'wtl-accept', text: '✓' });
        ok.setAttr('aria-label', 'Accept suggestion');
        ok.onclick = async () => {
          const area = b.areaStatus === 'suggested' ? b.area : null;
          await this.plugin.annotate(report, b, b.suggestion);
          if (area) await this.plugin.setArea(report, b, area);
          this.rerender(true);
          this.scheduleSave();
        };
      }
    }
  }

  taskLabel(t) {
    const bits = [t.desc];
    if (t.scheduled) bits.push(`⏳ ${t.scheduled}`);
    else if (t.due) bits.push(`📅 ${t.due}`);
    if (t.done) bits.push('✅');
    if (t.ghost) bits.push('(no longer found)');
    return bits.join('  ');
  }
}

// ---------------------------------------------------------------------------
// ```time-log``` block for weekly notes
//
//   week: this | last | 2026-09-28 | 2026-W40   (default: from the note's filename, else this week)
//   group: Project | Role | tag | task | calendar | none   (default: last view picked in the full log)
//   show: full | chart | hours | days | timeline | agenda | tracker | projects (default: full)
//   span: 6 months                               (projects: how far back, up to 1 year; default 12 weeks)
//   from: today                                  (agenda: hide days before today)
//   buttons: false                               (hide Review / Export / Open full log)

/**
 * Returns { anchor } for dates / this / last, { year, week } for week numbers
 * ("2026-W40", "W40", "Week 40"), or null. Week numbers are turned into dates
 * later using the week-start setting. `year` fills in references without one.
 */
function parseWeekRef(ref, year = null) {
  if (!ref) return null;
  const r = String(ref).trim().toLowerCase();
  if (r === 'this') return { anchor: moment() };
  if (r === 'last') return { anchor: moment().subtract(7, 'days') };
  let m = r.match(/(\d{4})[-\s_.]*w(\d{1,2})\b/);
  if (m) return { year: Number(m[1]), week: Number(m[2]) };
  m = r.match(/\d{4}-\d{2}-\d{2}/);
  if (m) return { anchor: moment(m[0], 'YYYY-MM-DD') };
  m = r.match(/(?:^|[^a-z0-9])w(?:eek)?\s*(\d{1,2})\b/);
  if (m) return { year: Number(year) || moment().year(), week: Number(m[1]) };
  return null;
}

class TimeLogBlock extends MarkdownRenderChild {
  constructor(plugin, el, source, sourcePath) {
    super(el);
    this.plugin = plugin;
    this.opts = {};
    for (const line of source.split('\n')) {
      const m = line.match(/^\s*([\w-]+)\s*:\s*(.+?)\s*$/);
      if (m) this.opts[m[1].toLowerCase()] = m[2];
    }
    this.sourcePath = sourcePath || '';
    this.isUpcoming = (this.opts.show || '').toLowerCase() === 'upcoming';
  }

  /** Week from: block option, note property, filename, folder path; else today. */
  resolveWeek() {
    const path = this.sourcePath;
    const name = path.split('/').pop().replace(/\.md$/, '');
    const pathYear = (path.match(/(?:^|\/)(\d{4})(?:\/|$|[-_ ])/) || [])[1];
    const fm = (this.plugin.app.metadataCache.getCache(path) || {}).frontmatter || {};
    const year = fm.year || pathYear;
    return parseWeekRef(this.opts.week, year)
      || parseWeekRef(fm.week, year) || parseWeekRef(fm.date, year)
      || parseWeekRef(name, year) || parseWeekRef(path, year)
      || { anchor: moment(), guessed: true };
  }

  onload() {
    (this.plugin.liveBlocks = this.plugin.liveBlocks || new Set()).add(this);
    this.render();
  }

  onunload() {
    if (this.plugin.liveBlocks) this.plugin.liveBlocks.delete(this);
  }

  async render() {
    const el = this.containerEl;
    if ((this.opts.show || '').toLowerCase() === 'projects') {
      el.addClass('wtl-block');
      this.projects = this.projects || { weeks: parseSpan(this.opts.span), dim: this.opts.group || null };
      return renderProjects(el, this.plugin, this.projects);
    }
    el.empty();
    el.addClass('wtl-block');
    if ((this.opts.show || '').toLowerCase() === 'tracker') {
      if (this.panel) this.removeChild(this.panel);
      this.panel = this.addChild(new Component());
      return renderTracker(el, this.plugin, this.panel);
    }
    if (this.isUpcoming) {
      this.upState = this.upState || upcomingState();
      const data = await this.plugin.upcoming();
      el.empty();
      return renderUpcoming(el, this.plugin, data, this.upState, { redraw: () => this.render() });
    }
    let report;
    try {
      this.week = this.resolveWeek();
      const anchor = this.week.anchor || await this.plugin.weekNumberStart(this.week.year, this.week.week);
      report = await this.plugin.buildReport(0, anchor);
    } catch (e) {
      el.createDiv({ cls: 'wtl-error', text: `Time log: ${e.message}` });
      return;
    }
    // Keep this week's CSV current while the block is on screen. Re-renders on every
    // label change; unchanged CSVs aren't rewritten and empty weeks are never saved.
    if (this.plugin.settings.autoExport && report.blocks.length) {
      try {
        await this.plugin.exportCsv(report, { quiet: true });
      } catch (e) {
        console.warn('Weekly Time Log: CSV save failed', e);
      }
    }
    const { path } = this.plugin.csvPath(report.start);

    const show = (this.opts.show || 'full').toLowerCase();
    if (!report.blocks.length && !this.plugin.calendarSettled()) {
      // Full Calendar is still loading (e.g. right after Obsidian starts); we redraw when it's in.
      el.createDiv({ cls: 'wtl-muted', text: 'Time log: waiting for your calendar to load…' });
      return;
    }
    const settings = this.plugin.settings;
    const areaDim = findDimension(settings, 'area');
    // Daily charts and the one-line summary go by Area unless the block says otherwise;
    // the detailed breakdown uses the grouping picked in the full log.
    const chartDim = this.opts.group ? findDimension(settings, this.opts.group) : areaDim;
    const dim = findDimension(settings, this.opts.group || this.opts.detail || settings.view);
    if (show === 'hours') return this.renderHours(report, chartDim);

    const head = el.createDiv({ cls: 'wtl-block-head' });
    head.createSpan({ cls: 'wtl-block-title', text: 'Time log' });
    head.createSpan({ cls: 'wtl-muted', text: `${report.start.format('MMM D')} – ${report.end.clone().subtract(1, 'day').format('MMM D')}` });
    if (this.week.guessed) {
      head.createSpan({ cls: 'wtl-muted', text: '· current week (add "week: 2026-W40" to pin)' });
    }

    const nativeTip = (node, text) => node.setAttr('aria-label', text);
    // group: none = plain single-colour daily charts
    const color = (this.opts.group || '').toLowerCase() === 'none' ? null : this.plugin.colorsFor(report, chartDim);
    if (show === 'days') {
      renderDays(el, report, nativeTip, color);
      return this.renderFoot(report, path);
    }
    if (show === 'agenda') {
      const areaColor = (this.opts.group || '').toLowerCase() === 'none' ? null : this.plugin.colorsFor(report, areaDim);
      renderAgenda(el, report, nativeTip, areaColor, { fromToday: (this.opts.from || '').toLowerCase() === 'today' });
      return this.renderFoot(report, path);
    }
    this.breakdown = this.breakdown || { dim: this.opts.detail || null };
    if (show === 'timeline') {
      renderTimeline(el, report, nativeTip, color);
      if (report.blocks.length) renderBreakdown(el, report, settings, this.breakdown, { colorsFor: d => this.plugin.colorsFor(report, d) });
      return this.renderFoot(report, path);
    }

    const total = report.blocks.reduce((a, b) => a + b.hours, 0);
    const confirmed = report.blocks.filter(b => b.status === 'confirmed').reduce((a, b) => a + b.hours, 0);
    const pending = report.blocks.filter(needsReview).length;
    const stats = show === 'chart' ? createDiv() : el.createDiv({ cls: 'wtl-block-stats' });
    const stat = (value, label) => {
      const d = stats.createDiv({ cls: 'wtl-block-stat' });
      d.createSpan({ cls: 'wtl-block-stat-value', text: value });
      d.createSpan({ cls: 'wtl-muted', text: label });
    };
    stat(`${fmtHours(total)} h`, 'logged');
    stat(`${fmtHours(confirmed)} h`, 'confirmed');
    stat(String(pending), 'to review');

    if (show === 'full' && report.blocks.length) {
      el.createDiv({ cls: 'wtl-block-sub', text: color ? `By day, by ${chartDim.label.toLowerCase()}` : 'By day' });
      renderDays(el, report, nativeTip, color);
    }

    if (report.blocks.length && show === 'full') {
      // Everything beyond areas is one click away.
      renderBreakdown(el, report, settings, this.breakdown, {
        title: 'Breakdown by area, tag, task…',
        colorsFor: d => this.plugin.colorsFor(report, d),
      });
    } else if (report.blocks.length) {
      el.createDiv({ cls: 'wtl-block-sub', text: `By ${dim.label.toLowerCase()}` });
      this.expanded = this.expanded || new Set();
      renderTree(el, buildTree(report.blocks, dim), {
        isOpen: k => this.expanded.has(k),
        toggle: k => { if (this.expanded.has(k)) this.expanded.delete(k); else this.expanded.add(k); },
        tip: (row, text) => row.setAttr('aria-label', text),
      });
    } else {
      el.createDiv({ cls: 'wtl-muted', text: this.plugin.calendarSettled() ? 'No calendar blocks this week.' : 'Waiting for your calendar to load…' });
    }

    this.renderFoot(report, path);
  }

  showButtons() {
    return String(this.opts.buttons || '').toLowerCase() !== 'false';
  }

  /** Review / Export CSV / Open full log, under every layout (unless "buttons: false"). */
  renderFoot(report, path) {
    if (!this.showButtons()) return;
    const pending = report.blocks.filter(needsReview).length;
    const foot = this.containerEl.createDiv({ cls: 'wtl-block-foot' });
    if (pending) {
      foot.createEl('button', { text: `Review ${pending}`, cls: 'mod-cta' }).onclick = () =>
        this.plugin.openReview(report, () => this.render());
    }
    foot.createEl('button', { text: 'Export CSV' }).onclick = async () => {
      await this.plugin.exportCsv(report);
      this.render();
    };
    foot.createEl('button', { text: 'Open full log' }).onclick = () => this.plugin.openView(report.start);
    renderSkippedLink(foot, this.plugin, report, () => this.plugin.refreshViews());
    const file = this.plugin.app.vault.getAbstractFileByPath(path);
    foot.createSpan({
      cls: 'wtl-muted',
      text: file instanceof TFile ? `Saved ${moment(file.stat.mtime).fromNow()} · ${path}` : 'Not exported yet',
    });
  }

  /** One line: "11.5 h logged · 6 h postdoc · 3 h student · 2 to review" */
  renderHours(report, dim) {
    const el = this.containerEl;
    el.removeClass('wtl-block');
    el.addClass('wtl-block-line');
    const total = report.blocks.reduce((a, b) => a + b.hours, 0);
    const pending = report.blocks.filter(needsReview).length;
    el.createSpan({ cls: 'wtl-line-total', text: `${fmtHours(total)} h` });
    el.createSpan({ text: ' logged' });
    const groups = buildTree(report.blocks, dim).filter(g => !g.muted).slice(0, 4);
    for (const g of groups) {
      el.createSpan({ cls: 'wtl-muted', text: ' · ' });
      el.createSpan({ text: `${fmtHours1(g.hours)} h ${g.label}` });
    }
    if (!this.showButtons()) return;
    const link = (text, fn) => {
      el.createSpan({ cls: 'wtl-muted', text: ' · ' });
      const a = el.createEl('a', { text, href: '#', cls: 'wtl-line-link' });
      a.onclick = e => { e.preventDefault(); fn(); };
    };
    if (pending) link(`review ${pending}`, () => this.plugin.openReview(report, () => this.render()));
    link('export', async () => { await this.plugin.exportCsv(report); this.render(); });
    link('open log', () => this.plugin.openView(report.start));
    if (skippedCount(report)) {
      el.createSpan({ cls: 'wtl-muted', text: ' · ' });
      renderSkippedLink(el, this.plugin, report, () => this.plugin.refreshViews());
    }
  }
}

// ---------------------------------------------------------------------------
// "N calendar events not shown — why?"

/** Events in the week that didn't become blocks (Tasks calendar excluded: off by design). */
function skippedCount(report) {
  return (report.calendars || []).reduce((a, c) => a + (c.type === 'tasks' ? 0 : c.off) + c.allDay.length + c.rules.length + c.noTime.length, 0);
}

function renderSkippedLink(parent, plugin, report, onChange) {
  const n = skippedCount(report);
  if (!n) return;
  const a = parent.createEl('a', { cls: 'wtl-line-link wtl-skipped-link', href: '#', text: `${plural(n, 'calendar event')} not shown — why?` });
  a.onclick = e => { e.preventDefault(); new SkippedModal(plugin.app, plugin, report, onChange).open(); };
}

class SkippedModal extends Modal {
  constructor(app, plugin, report, onChange) {
    super(app);
    this.plugin = plugin;
    this.report = report;
    this.onChange = onChange;
  }

  onOpen() {
    const el = this.contentEl;
    el.addClass('wtl-skipped');
    el.createEl('h3', { text: 'Calendars this week' });
    for (const c of this.report.calendars || []) {
      const box = el.createDiv({ cls: 'wtl-skipped-cal' });
      const head = box.createDiv({ cls: 'wtl-skipped-head' });
      head.createSpan({ cls: 'wtl-skipped-name', text: c.name });
      head.createSpan({ cls: 'wtl-muted', text: c.included ? `${plural(c.shown, 'block')} shown` : 'switched off' });
      if (!c.included) {
        const why = c.type === 'tasks' ? 'Tasks calendar: off by default, since these are tasks rather than time blocks.' : 'Switched off in this plugin\'s settings.';
        box.createDiv({ cls: 'wtl-muted', text: `${why}${c.off ? ` ${plural(c.off, 'event')} this week.` : ''}` });
        const btn = box.createEl('button', { text: `Include ${c.name}`, cls: c.type === 'tasks' ? '' : 'mod-cta' });
        btn.onclick = async () => {
          this.plugin.settings.calendarChoices = this.plugin.settings.calendarChoices || {};
          this.plugin.settings.calendarChoices[c.id] = true;
          await this.plugin.saveSettings();
          this.close();
          this.onChange();
        };
      }
      if (c.allDay.length) {
        box.createDiv({ cls: 'wtl-muted', text: `All-day, not counted as time (${c.allDay.length}): ${[...new Set(c.allDay)].join(', ')}` });
      }
      for (const r of c.rules) {
        box.createDiv({ cls: 'wtl-skipped-rule', text: `Repeating "${r.title}": pattern not supported yet (${r.rule}). Tell me this rule and I can add it.` });
      }
      if (c.noTime.length) {
        box.createDiv({ cls: 'wtl-muted', text: `Repeating without a start time: ${[...new Set(c.noTime)].join(', ')}` });
      }
    }
    el.createDiv({ cls: 'wtl-muted wtl-skipped-foot', text: 'Calendars you add later are included automatically.' });
  }

  onClose() {
    this.contentEl.empty();
  }
}

// ---------------------------------------------------------------------------
// Review: one block at a time, keyboard driven

class ReviewModal extends Modal {
  constructor(app, plugin, report, onDone) {
    super(app);
    this.plugin = plugin;
    this.report = report;
    this.onDone = onDone;
    this.queue = report.blocks.filter(needsReview);
    this.i = 0;
    this.choices = [];
  }

  onOpen() {
    this.modalEl.addClass('wtl-review');
    // Shortcuts are off while typing in the label field.
    const key = (k, fn) => this.scope.register([], k, () => {
      if (this.input && document.activeElement === this.input) return true;
      fn();
      return false;
    });
    for (let n = 1; n <= 9; n++) key(String(n), () => this.pick(n - 1));
    key('0', () => this.choose({ kind: 'none' }));
    key('Enter', () => this.pick(0));
    key('s', () => this.next());
    key('ArrowRight', () => this.next());
    key('ArrowLeft', () => this.prev());
    key('/', () => this.input && this.input.focus());
    // Shift+1…8 picks an area (number keys alone pick a label).
    this.modalEl.addEventListener('keydown', e => {
      if (!e.shiftKey || e.metaKey || e.ctrlKey || e.altKey || !/^Digit[1-8]$/.test(e.code)) return;
      if (this.input && document.activeElement === this.input) return;
      const hit = (this.areaKeys || [])[Number(e.code.slice(5)) - 1];
      if (!hit) return;
      e.preventDefault();
      e.stopPropagation();
      hit[0].click();
    }, true);
    this.render();
  }

  onClose() {
    this.contentEl.empty();
    this.onDone();
  }

  current() {
    return this.queue[this.i];
  }

  render() {
    const el = this.contentEl;
    el.empty();
    const b = this.current();
    if (!b) {
      el.createEl('h3', { text: 'All caught up' });
      el.createDiv({ cls: 'wtl-muted', text: 'Every block this week has a confirmed label.' });
      el.createEl('button', { text: 'Close', cls: 'mod-cta' }).onclick = () => this.close();
      return;
    }

    el.createDiv({ cls: 'wtl-review-progress', text: `Block ${this.i + 1} of ${this.queue.length}` });
    const card = el.createDiv({ cls: 'wtl-review-block' });
    card.createDiv({ cls: 'wtl-review-title', text: b.title });
    card.createDiv({
      cls: 'wtl-muted',
      text: `${b.start.format('ddd MMM D · h:mm')}–${b.end.format('h:mma')} · ${fmtHours(b.hours)} h · ${b.calendar}`,
    });
    if (b.description) card.createDiv({ cls: 'wtl-review-desc', text: b.description.slice(0, 240) });

    // Area, saved together with whatever label you pick below.
    if (this.areaFor !== b.key) {
      this.areaFor = b.key;
      this.area = b.area || null;
    }
    const areas = parseAreas(this.plugin.settings.areas);
    const areaColor = this.plugin.colorsFor(this.report, findDimension(this.plugin.settings, 'area'));
    const row = el.createDiv({ cls: 'wtl-area-row' });
    row.createSpan({ cls: 'wtl-area-row-label', text: 'Area' });
    const areaBtns = [];
    const sync = () => {
      for (const [x, n] of areaBtns) {
        x.toggleClass('is-active', n === this.area);
        x.setAttr('aria-pressed', String(n === this.area));
      }
    };
    areas.forEach((a, i) => {
      const btn = row.createEl('button', { cls: 'wtl-area-btn' });
      btn.createSpan({ cls: 'wtl-area-check', text: '✓' });
      paint(btn.createSpan({ cls: 'wtl-swatch' }), areaColor, a.name);
      btn.createSpan({ text: a.name });
      btn.createSpan({ cls: 'wtl-area-key', text: `⇧${i + 1}` });
      areaBtns.push([btn, a.name]);
      btn.onclick = e => {
        e.preventDefault();
        this.area = this.area === a.name ? null : a.name;
        sync();
      };
    });
    sync();
    this.areaKeys = areaBtns; // Shift+1…8 (see onOpen)
    if (b.areaStatus === 'suggested' && b.areaWhy.length) {
      el.createDiv({ cls: 'wtl-review-why wtl-area-why', text: `Area suggested: ${b.areaWhy.join(' · ')}` });
    }

    // Options: suggestion first, then other task candidates, then tag-only.
    const choices = [];
    const seen = new Set();
    const add = (choice, reasons, suggested, keep = false) => {
      const v = choiceValue(choice);
      if (seen.has(v)) return;
      seen.add(v);
      choices.push({ choice, reasons, suggested, keep });
    };
    // Label already confirmed (here for its area): option 1 keeps it, so Enter just saves the area.
    const keep = b.status === 'confirmed' ? b.choice : null;
    if (keep) add(keep, ['your confirmed label'], true, true);
    if (b.suggestion && b.suggestion.kind !== 'none') add(b.suggestion, b.suggestion.reasons, !keep);
    for (const c of b.candidates.slice(0, 4)) add({ kind: 'task', task: c.task }, c.reasons);
    for (const t of b.tagRank.slice(0, 2)) if (t.p >= 0.3) add({ kind: 'tag', tags: [t.tag] }, [t.why]);
    this.choices = choices;

    const list = el.createDiv({ cls: 'wtl-review-options' });
    choices.forEach((c, idx) => {
      const row = list.createDiv({ cls: 'wtl-review-option' + (c.suggested ? ' is-suggested' : '') });
      row.createSpan({ cls: 'wtl-key', text: String(idx + 1) });
      const main = row.createDiv({ cls: 'wtl-review-option-main' });
      const name = main.createDiv({ cls: 'wtl-review-option-name' });
      if (c.keep) {
        name.setText(`Keep label: ${choiceLabel(c.choice)}`);
      } else if (c.choice.kind === 'task') {
        name.setText(c.choice.task.desc);
        const meta = [];
        if (c.choice.task.tags.length) meta.push(c.choice.task.tags.map(t => '#' + t).join(' '));
        if (c.choice.task.scheduled) meta.push(`⏳ ${c.choice.task.scheduled}`);
        if (meta.length) name.createSpan({ cls: 'wtl-review-meta', text: '  ' + meta.join('  ') });
      } else if (c.choice.kind === 'tag') {
        name.setText(hashes(c.choice.tags));
        name.createSpan({ cls: 'wtl-review-meta', text: '  no specific task' });
      } else {
        name.setText(choiceLabel(c.choice));
      }
      if (c.reasons && c.reasons.length) main.createDiv({ cls: 'wtl-review-why', text: c.reasons.join(' · ') });
      if (c.suggested) row.createSpan({ cls: 'wtl-badge wtl-badge-suggested', text: 'suggested' });
      row.onclick = () => this.pick(idx);
    });

    const noneSuggested = !keep && b.suggestion && b.suggestion.kind === 'none';
    const noneRow = list.createDiv({ cls: 'wtl-review-option' + (noneSuggested ? ' is-suggested' : '') });
    noneRow.createSpan({ cls: 'wtl-key', text: '0' });
    const nm = noneRow.createDiv({ cls: 'wtl-review-option-main' });
    nm.createDiv({ cls: 'wtl-review-option-name', text: 'Not task work' });
    if (noneSuggested) {
      nm.createDiv({ cls: 'wtl-review-why', text: b.suggestion.reasons.join(' · ') });
      noneRow.createSpan({ cls: 'wtl-badge wtl-badge-suggested', text: 'suggested' });
      // Enter accepts the highlighted suggestion.
      this.choices.unshift({ choice: { kind: 'none' }, hidden: true });
    }
    noneRow.onclick = () => this.choose({ kind: 'none' });

    const typed = list.createDiv({ cls: 'wtl-review-option wtl-review-type' });
    typed.createSpan({ cls: 'wtl-key', text: '/' });
    const picker = new LabelPicker(this.app, typed, labelItems(this.report, b), null, choice => this.choose(choice), {
      placeholder: 'Add tasks and #tags; Enter on an empty field saves',
    });
    this.input = picker.input;

    const foot = el.createDiv({ cls: 'wtl-review-foot' });
    foot.createDiv({ cls: 'wtl-muted', text: '⇧1–8 area · 1–9 label · Enter accept · 0 not task work · / add tasks & tags · S skip · ← back' });
    const btns = foot.createDiv({ cls: 'wtl-review-buttons' });
    if (this.i > 0) btns.createEl('button', { text: 'Back' }).onclick = () => this.prev();
    btns.createEl('button', { text: 'Skip' }).onclick = () => this.next();
  }

  pick(idx) {
    const visible = this.choices.filter(c => !c.hidden);
    // Enter (idx 0) prefers the highlighted suggestion even when it is "not task work".
    const c = idx === 0 && this.choices[0] && this.choices[0].hidden ? this.choices[0] : visible[idx];
    return c ? this.choose(c.choice) : Promise.resolve();
  }

  async choose(choice) {
    if (this.saving) return; // one save at a time (fast double Enter)
    this.saving = true;
    try {
      const b = this.current();
      const area = this.area; // read before saving: the label save re-scores the week
      await this.plugin.annotate(this.report, b, choice);
      if (area) await this.plugin.setArea(this.report, b, area);
    } finally {
      this.saving = false;
    }
    this.next();
  }

  next() {
    this.i++;
    this.render();
  }

  prev() {
    if (this.i > 0) this.i--;
    this.render();
  }
}

// ---------------------------------------------------------------------------
// Settings

class TimeLogSettings extends PluginSettingTab {
  constructor(app, plugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  /** What the import folder holds right now, and which types still need an area. */
  async showImport(el) {
    el.empty();
    const res = await this.plugin.loadImported();
    if (!res.folder) return el.setText('No folder set.');
    if (res.missing) return el.setText(`Folder not found yet: ${res.folder}. Create it and drop exports in.`);
    if (!res.files.length) return el.setText('No CSV files in the folder yet.');
    for (const f of res.files) {
      el.createDiv({
        text: f.header
          ? `${f.name}: ${plural(f.used, 'entry').replace('entrys', 'entries')}${f.skipped ? `, ${plural(f.skipped, 'row')} skipped (unreadable times)` : ''}`
          : `${f.name}: no activity/from/to columns found, so nothing was read. Send me the first two lines and I'll match the format.`,
      });
    }
    if (res.entries.length) {
      const span = [Math.min(...res.entries.map(e => e.start)), Math.max(...res.entries.map(e => e.end))];
      el.createDiv({ text: `${res.entries.length} entries, ${moment(span[0]).format('MMM YYYY')} – ${moment(span[1]).format('MMM YYYY')}.` });
    }
    const mapped = new Set(this.plugin.activities().filter(a => a.area).map(a => a.name.toLowerCase()));
    const hours = new Map();
    for (const e of res.entries) if (!mapped.has(e.activity.toLowerCase())) bump(hours, e.activity, (e.end - e.start) / 36e5);
    if (hours.size) {
      const top = [...hours].sort((a, b) => b[1] - a[1]).slice(0, 12).map(([n, h]) => `${n} (${Math.round(h)} h)`);
      el.createDiv({ text: `Types without an area (add "Type: Area" lines above): ${top.join(', ')}${hours.size > 12 ? ', …' : ''}` });
    }
  }

  async display() {
    const { containerEl } = this;
    const s = this.plugin.settings;
    containerEl.empty();

    let sources = [];
    try {
      sources = (await this.plugin.calendarSources()).sources;
    } catch (e) {
      containerEl.createEl('p', { text: e.message });
    }

    containerEl.createEl('h3', { text: 'Calendars to log' });
    s.calendarChoices = s.calendarChoices || {};
    for (const src of sources) {
      new Setting(containerEl)
        .setName(src.name || src.id)
        .setDesc(src.type === 'tasks' ? 'Tasks shown on the calendar (off by default: these are tasks, not blocks)' : src.type)
        .addToggle(t => t.setValue(this.plugin.calendarIncluded(src)).onChange(async v => {
          s.calendarChoices[src.id] = v; // only this calendar; new calendars still default on
          await this.plugin.saveSettings();
          this.plugin.refreshViews();
        }));
    }

    containerEl.createEl('h3', { text: 'Options' });
    new Setting(containerEl)
      .setName('Week starts on')
      .addDropdown(d => d
        .addOptions({ calendar: 'Same as calendar', 0: 'Sunday', 1: 'Monday' })
        .setValue(String(s.weekStart))
        .onChange(async v => { s.weekStart = v; await this.plugin.saveSettings(); }));

    new Setting(containerEl)
      .setName('CSV export folder')
      .addText(t => t.setValue(s.exportFolder).onChange(async v => { s.exportFolder = v.trim() || 'Time Logs'; await this.plugin.saveSettings(); }));

    const ar = new Setting(containerEl)
      .setName('Areas')
      .setDesc('Broad categories for all your time, predicted for every block (not tags). One per line: ' +
        '"Area: hint words, #tags". Hint words match block titles; #tags count blocks with that tag. ' +
        'Up to 8; the order sets their chart colours.')
      .addTextArea(t => {
        t.setValue(s.areas || '').onChange(async v => { s.areas = v; await this.plugin.saveSettings(); });
        t.inputEl.rows = 7;
        t.inputEl.addClass('wtl-groups-input');
      });
    ar.settingEl.addClass('wtl-setting-wide');

    new Setting(containerEl)
      .setName('Area for task work')
      .setDesc('Used for blocks attached to a task or tag when nothing else points to an area.')
      .addDropdown(d => {
        d.addOption('', 'None (leave unsorted)');
        for (const a of parseAreas(s.areas)) d.addOption(a.name, a.name);
        d.setValue(s.defaultTaskArea || '').onChange(async v => { s.defaultTaskArea = v; await this.plugin.saveSettings(); });
      });

    const ac = new Setting(containerEl)
      .setName('Activities')
      .setDesc('One per line: "Activity: Area" (the area must match one above). Sorts aTimeLogger types into areas, ' +
        'and gives the Tracker panel its buttons. Reload the plugin to get "Track: …" commands for new ones.')
      .addTextArea(t => {
        t.setValue(s.activities || '').onChange(async v => {
          s.activities = v;
          await this.plugin.saveSettings();
          for (const leaf of this.app.workspace.getLeavesOfType(TRACKER_VIEW)) leaf.view.draw();
        });
        t.inputEl.rows = 5;
        t.inputEl.addClass('wtl-groups-input');
      });
    ac.settingEl.addClass('wtl-setting-wide');

    const imp = new Setting(containerEl)
      .setName('aTimeLogger exports')
      .setDesc('Folder with aTimeLogger CSV exports: a vault folder, or a full path on this Mac (e.g. an iCloud Drive folder). ' +
        'Every CSV in it is read; overlapping exports are fine. Types are sorted into areas with the Activities list above.')
      .addText(t => t.setPlaceholder('Time Logs/aTimeLogger').setValue(s.importFolder || '').onChange(async v => {
        s.importFolder = v.trim();
        this.plugin.importCache = null;
        await this.plugin.saveSettings();
      }))
      .addButton(b => b.setButtonText('Check').onClick(() => this.showImport(status)));
    const status = imp.settingEl.createDiv({ cls: 'wtl-import-status wtl-muted' });
    this.showImport(status);

    const tg = new Setting(containerEl)
      .setName('Tag groupings')
      .setDesc('One per line. Each becomes a chart view and a CSV column. ' +
        'Parentheses list extra tags that count toward a value; nested tags (#phd/thesis) match their parent.')
      .addTextArea(t => {
        t.setPlaceholder('Project: uist2026, chi2026, phd\nRole: postdoc (uist2026, chi2026), faculty (teaching)')
          .setValue(s.tagGroups || '')
          .onChange(async v => { s.tagGroups = v; await this.plugin.saveSettings(); });
        t.inputEl.rows = 4;
        t.inputEl.addClass('wtl-groups-input');
      });
    tg.settingEl.addClass('wtl-setting-wide');

    new Setting(containerEl)
      .setName('Auto-save CSV')
      .setDesc('Keep CSVs in the export folder current: whenever a time-log block is shown or its labels change, ' +
        'and once a day for last week. Unreviewed blocks are marked "suggested".')
      .addToggle(t => t.setValue(s.autoExport).onChange(async v => { s.autoExport = v; await this.plugin.saveSettings(); }));

    new Setting(containerEl)
      .setName('Review reminders')
      .setDesc('Once a day, remind me while last week still has blocks to review.')
      .addToggle(t => t.setValue(s.remind).onChange(async v => { s.remind = v; await this.plugin.saveSettings(); }));

    new Setting(containerEl)
      .setName('Use my tag colours in charts')
      .setDesc('Charts reuse the colours your tags already have (e.g. from the Colored Tags plugin or CSS snippets). ' +
        'Tags without one get a colour from a colour-blind-safe palette.')
      .addToggle(t => t.setValue(s.useTagColors).onChange(async v => {
        s.useTagColors = v;
        this.plugin.tagColorCache = null;
        await this.plugin.saveSettings();
        this.plugin.refreshViews();
      }));

    new Setting(containerEl)
      .setName('Suggestion strictness')
      .setDesc('Higher = fewer, more confident task suggestions.')
      .addSlider(sl => sl.setLimits(0.3, 1.2, 0.05).setValue(s.minScore).setDynamicTooltip()
        .onChange(async v => { s.minScore = v; await this.plugin.saveSettings(); }));

    new Setting(containerEl)
      .setName('Forget learned labels')
      .setDesc(`${plural(Object.keys(s.annotations).length, 'confirmed label')} and ` +
        `${plural(Object.keys(s.areaLabels || {}).length, 'confirmed area')} used to make suggestions.`)
      .addButton(b => b.setButtonText('Reset').setWarning().onClick(async () => {
        if (!window.confirm('Forget every confirmed label and area? Suggestions will start from scratch.')) return;
        s.annotations = {};
        s.areaLabels = {};
        await this.plugin.saveSettings();
        this.display();
      }));

    new Setting(containerEl)
      .setName('Data file')
      .setDesc('Your labels and these settings live in this vault file, so reinstalling or upgrading the plugin keeps them. ' +
        'Changing the path writes a copy there; the old file is left in place.')
      .addText(t => t.setValue(s.dataFile).onChange(async v => {
        const path = v.trim();
        if (!path.endsWith('.json')) return;
        s.dataFile = path;
        this.plugin.dataFileError = null;
        await this.plugin.saveSettings();
      }));

    new Setting(containerEl)
      .setName('Calendar access')
      .setDesc(s.token ? 'Authorized with Full Calendar.' : 'Will ask Full Calendar for access on first run.')
      .addButton(b => b.setButtonText('Re-authorize').onClick(async () => {
        s.token = null;
        await this.plugin.saveSettings();
        this.display();
      }));

    containerEl.createEl('h3', { text: 'Coming up' });
    const changed = async () => {
      await this.plugin.saveSettings();
      this.plugin.refreshUpcoming();
    };
    new Setting(containerEl)
      .setName('Weeks ahead')
      .setDesc('Weeks shown in the panel\'s grid. Tasks further out are still listed under Later.')
      .addText(t => t.setValue(String(s.upcomingWeeks)).onChange(async v => {
        const n = parseInt(v, 10);
        if (n >= 1 && n <= 26) { s.upcomingWeeks = n; await changed(); }
      }));
    new Setting(containerEl)
      .setName('Hours from the last … weeks')
      .setDesc('Calendar time matched to a task counts towards it if it was in this many weeks before this one.')
      .addText(t => t.setValue(String(s.upcomingLookback)).onChange(async v => {
        const n = parseInt(v, 10);
        if (n >= 0 && n <= 52) { s.upcomingLookback = n; await changed(); }
      }));
    new Setting(containerEl)
      .setName('Leave out tags')
      .setDesc('Tasks with any of these tags are not shown. Separate with commas.')
      .addText(t => t.setPlaceholder('#papers_unread').setValue(s.upcomingSkipTags || '').onChange(async v => {
        s.upcomingSkipTags = v;
        await changed();
      }));
    new Setting(containerEl)
      .setName('Show every task in Full Calendar')
      .setDesc('Full Calendar shows tasks on one date (⏳ or 📅, as set in its Tasks settings) and leaves out tasks ' +
        'that only have the other. Add those to it too. Click one to edit it (Cmd/Ctrl-click opens its note), right-click to ' +
        'move it, or drag it to another day.')
      .addToggle(t => t.setValue(s.fcAllTasks !== false).onChange(async v => {
        s.fcAllTasks = v;
        await this.plugin.saveSettings();
        this.plugin.syncExtraTasks();
      }));
    new Setting(containerEl)
      .setName('Their colour')
      .setDesc('The colour of the tasks added to Full Calendar. Reset to use its Tasks calendar\'s colour.')
      .addColorPicker(c => c.setValue(s.fcTaskColor || '#808080').onChange(async v => {
        s.fcTaskColor = v;
        await this.plugin.saveSettings();
        this.plugin.syncExtraTasks();
      }))
      .addExtraButton(b => b.setIcon('rotate-ccw').setTooltip('Its Tasks calendar\'s colour').onClick(async () => {
        s.fcTaskColor = '';
        await this.plugin.saveSettings();
        this.plugin.syncExtraTasks();
        this.display();
      }));
    new Setting(containerEl)
      .setName('Block length')
      .setDesc('Hours booked when you drop a task on a time in Full Calendar (stretch it there afterwards).')
      .addDropdown(d => d
        .addOptions({ 0.5: '30 minutes', 1: '1 hour', 1.5: '1.5 hours', 2: '2 hours', 3: '3 hours' })
        .setValue(String(s.blockHours || 1))
        .onChange(async v => { s.blockHours = Number(v); await this.plugin.saveSettings(); }));
    if (sources.length) {
      new Setting(containerEl)
        .setName('Book blocks on')
        .setDesc('The calendar a block goes on when you drop a task on a time.')
        .addDropdown(d => {
          d.addOption('', 'A calendar called "Planned", if there is one');
          for (const src of sources.filter(x => x.type !== 'tasks')) d.addOption(src.id, src.name || src.id);
          d.setValue(s.planCalendar || '').onChange(async v => { s.planCalendar = v || null; await this.plugin.saveSettings(); });
        });
    }
    new Setting(containerEl)
      .setName('What needs a plan')
      .setDesc('Tasks like this with no hours logged or booked are flagged until you put time in or say "no plan needed". ' +
        'A task you gave an estimate (in its details, or #est_3h when you write it) is flagged while what\'s done and booked before it\'s due falls short.')
      .addDropdown(d => d
        .addOptions({
          dated: 'Anything scheduled or due in the next 2 weeks',
          due: 'Only 📅 deadlines',
        })
        .setValue(s.planRule || 'dated')
        .onChange(async v => { s.planRule = v; await changed(); }));
    const quiet = Object.keys(s.noPlanNeeded || {}).length;
    new Setting(containerEl)
      .setName('No plan needed')
      .setDesc(`${plural(quiet, 'task')} you said ${quiet === 1 ? 'is' : 'are'} too small to need time booked. ` +
        `To say so when you write a task, put #${NO_PLAN_TAG} on it.`)
      .addButton(b => b.setButtonText('Ask about them again').setDisabled(!quiet).onClick(async () => {
        s.noPlanNeeded = {};
        await changed();
        this.display();
      }));
  }
}

module.exports.taskDate = taskDate;
module.exports.needsPlan = needsPlan;
module.exports.taskTime = taskTime;
module.exports.taskBlock = taskBlock;
module.exports.bucketOf = bucketOf;
module.exports.taskHours = taskHours;
module.exports.whenLabel = whenLabel;
module.exports.withDate = withDate;
module.exports.parseHours = parseHours;
module.exports.suggestEstimate = suggestEstimate;
module.exports.deadlineOf = deadlineOf;
module.exports.lineOf = lineOf;
module.exports.duplicateEvents = duplicateEvents;
module.exports.parseTask = parseTask;
