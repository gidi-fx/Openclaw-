import { loadCron, saveCron } from './store.js';
import { newId, nowIso } from './util.js';

function parseField(field, min, max) {
  const values = new Set();
  for (const part of String(field).split(',')) {
    const stepMatch = part.match(/^(\*|\d+(?:-\d+)?)\/(\d+)$/);
    if (part === '*') {
      for (let i = min; i <= max; i += 1) values.add(i);
    } else if (stepMatch) {
      const start = stepMatch[1] === '*' ? min : Number(stepMatch[1].split('-')[0]);
      const end = stepMatch[1].includes('-') ? Number(stepMatch[1].split('-')[1]) : max;
      const step = Number(stepMatch[2]);
      for (let i = start; i <= end; i += step) values.add(i);
    } else if (part.includes('-')) {
      const [start, end] = part.split('-').map(Number);
      for (let i = start; i <= end; i += 1) values.add(i);
    } else if (part !== '') {
      values.add(Number(part));
    }
  }
  return values;
}

export function isValidCron(expr) {
  const fields = String(expr || '').trim().split(/\s+/);
  if (fields.length !== 5) return false;
  try {
    parseField(fields[0], 0, 59);
    parseField(fields[1], 0, 23);
    parseField(fields[2], 1, 31);
    parseField(fields[3], 1, 12);
    parseField(fields[4], 0, 6);
    return true;
  } catch {
    return false;
  }
}

export function nextRun(expr, from = new Date()) {
  const fields = String(expr).trim().split(/\s+/);
  if (fields.length !== 5) return null;
  const [minF, hourF, domF, monthF, dowF] = fields;
  const date = new Date(from.getTime());
  date.setUTCSeconds(0, 0);
  date.setUTCMinutes(date.getUTCMinutes() + 1);
  for (let i = 0; i < 366 * 24 * 60; i += 1) {
    const minute = date.getUTCMinutes();
    const hour = date.getUTCHours();
    const dom = date.getUTCDate();
    const month = date.getUTCMonth() + 1;
    const dow = date.getUTCDay();
    if (parseField(minF, 0, 59).has(minute)
      && parseField(hourF, 0, 23).has(hour)
      && parseField(domF, 1, 31).has(dom)
      && parseField(monthF, 1, 12).has(month)
      && parseField(dowF, 0, 6).has(dow)) {
      return date.toISOString();
    }
    date.setUTCMinutes(date.getUTCMinutes() + 1);
  }
  return null;
}

export async function listJobs() {
  const jobs = await loadCron();
  return jobs.map((job) => ({ ...job, nextRun: job.enabled && isValidCron(job.schedule) ? nextRun(job.schedule) : null }));
}

export async function addJob({ name, schedule, prompt, session = 'agent:main:cron' }) {
  if (!isValidCron(schedule)) throw new Error('Schedule must be a 5-field cron expression, for example "0 */6 * * *".');
  if (!String(prompt || '').trim()) throw new Error('Prompt is required.');
  const jobs = await loadCron();
  const job = {
    id: newId('job_'),
    name: String(name || prompt).slice(0, 80),
    schedule,
    prompt: String(prompt),
    session,
    enabled: true,
    createdAt: nowIso(),
    lastRun: null,
    lastResult: '',
  };
  jobs.push(job);
  await saveCron(jobs);
  return job;
}

export async function updateJob(id, patch) {
  const jobs = await loadCron();
  const job = jobs.find((j) => j.id === id);
  if (!job) throw new Error('Job not found.');
  if (patch.schedule && !isValidCron(patch.schedule)) throw new Error('Invalid cron expression.');
  Object.assign(job, patch, { id: job.id });
  await saveCron(jobs);
  return job;
}

export async function deleteJob(id) {
  const jobs = await loadCron();
  await saveCron(jobs.filter((j) => j.id !== id));
}

export async function runJob(job, runAgent) {
  const result = await runAgent({ text: job.prompt, sessionId: job.session, channel: 'cron', agent: 'cron' });
  const jobs = await loadCron();
  const stored = jobs.find((j) => j.id === job.id);
  if (stored) {
    stored.lastRun = nowIso();
    stored.lastResult = String(result.reply).slice(0, 2000);
    await saveCron(jobs);
  }
  return result;
}

export function startScheduler(runAgent) {
  let lastMinute = '';
  const tick = async () => {
    try {
      const now = new Date();
      const minuteKey = now.toISOString().slice(0, 16);
      if (minuteKey === lastMinute) return;
      lastMinute = minuteKey;
      const jobs = await loadCron();
      for (const job of jobs) {
        if (!job.enabled || !isValidCron(job.schedule)) continue;
        const fields = job.schedule.trim().split(/\s+/);
        const due = parseField(fields[0], 0, 59).has(now.getUTCMinutes())
          && parseField(fields[1], 0, 23).has(now.getUTCHours())
          && parseField(fields[2], 1, 31).has(now.getUTCDate())
          && parseField(fields[3], 1, 12).has(now.getUTCMonth() + 1)
          && parseField(fields[4], 0, 6).has(now.getUTCDay());
        if (due) {
          runJob(job, runAgent).catch((err) => console.error(`[cron] ${job.id}: ${err.message}`));
        }
      }
    } catch (err) {
      console.error(`[cron] tick failed: ${err.message}`);
    }
  };
  setInterval(tick, 20000);
  tick();
}
