import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { listSkills, loadSkillsState, paths, saveSkillsState } from './store.js';
import { nowIso } from './util.js';

const execFileAsync = promisify(execFile);

function safeName(value) {
  return String(value || '')
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60);
}

function parseRepoUrl(raw) {
  const cleaned = String(raw || '').trim().replace(/\.git$/i, '').replace(/\/+$/, '');
  const match = cleaned.match(/^https?:\/\/(?:www\.)?([^/]+)\/([^/]+)\/([^/]+)(?:\/tree\/([^/]+)(?:\/(.+))?)?$/);
  if (!match) return null;
  const [, host, owner, repo, branch, subpath] = match;
  if (!/^(github\.com|gitlab\.com)$/i.test(host)) return null;
  return {
    host,
    owner,
    repo,
    branch: branch || '',
    subpath: (subpath || '').replace(/\/+$/, ''),
    cloneUrl: `https://${host}/${owner}/${repo}.git`,
  };
}

async function hasSkillFile(dir) {
  try {
    await fs.access(path.join(dir, 'SKILL.md'));
    return true;
  } catch {
    return false;
  }
}

async function copySkill(from, id) {
  const dest = path.join(paths.skillsDir, id);
  await fs.rm(dest, { recursive: true, force: true });
  await fs.mkdir(paths.skillsDir, { recursive: true });
  await fs.cp(from, dest, { recursive: true });
  return dest;
}

async function skillIdsIn(dir) {
  const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
  const found = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
    if (await hasSkillFile(path.join(dir, entry.name))) found.push(entry.name);
  }
  return found;
}

export async function installSkill(source) {
  const raw = String(source || '').trim();
  if (!raw) {
    const err = new Error('Enter a GitHub URL or a skill name.');
    err.status = 400;
    throw err;
  }
  const state = await loadSkillsState();
  const skills = await listSkills();

  const repo = parseRepoUrl(raw);
  if (!repo) {
    const match = skills.find((skill) => skill.id.toLowerCase() === raw.toLowerCase() || skill.name.toLowerCase() === raw.toLowerCase());
    if (!match) {
      const err = new Error('Skill not found. Paste a GitHub URL, for example https://github.com/owner/repo');
      err.status = 404;
      throw err;
    }
    state.disabled = (state.disabled || []).filter((id) => id !== match.id);
    await saveSkillsState(state);
    return { ok: true, message: `Enabled skill "${match.name}".`, installed: [] };
  }

  await fs.mkdir(paths.skillsDir, { recursive: true });
  const tmp = path.join('/tmp', `skill-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`);
  const args = ['clone', '--depth', '1'];
  if (repo.branch) args.push('--branch', repo.branch);
  args.push(repo.cloneUrl, tmp);
  try {
    await execFileAsync('git', args, { timeout: 180000, maxBuffer: 4 * 1024 * 1024 });
  } catch (err) {
    await fs.rm(tmp, { recursive: true, force: true }).catch(() => {});
    const message = String(err.stderr || err.message || '').split('\n').slice(-3).join(' ').trim();
    const error = new Error(`git clone failed: ${message || 'check the URL and that the repository is public.'}`);
    error.status = 400;
    throw error;
  }

  try {
    const target = repo.subpath ? path.join(tmp, repo.subpath) : tmp;
    const installed = [];
    if (await hasSkillFile(target)) {
      const id = safeName(repo.subpath ? path.basename(target) : repo.repo);
      await copySkill(target, id);
      installed.push(id);
    } else {
      for (const folder of ['skills', '.claude/skills', '']) {
        const dir = path.join(target, folder);
        const ids = await skillIdsIn(dir);
        for (const name of ids) {
          const id = safeName(name);
          await copySkill(path.join(dir, name), id);
          installed.push(id);
        }
        if (installed.length) break;
      }
    }
    if (!installed.length) {
      const error = new Error('No SKILL.md found in that repository. Use the URL of a skill folder or a skills repo.');
      error.status = 400;
      throw error;
    }
    state.installed = [...(state.installed || []).filter((item) => !installed.includes(item.id)), ...installed.map((id) => ({ id, source: raw, at: nowIso() }))];
    state.disabled = (state.disabled || []).filter((id) => !installed.includes(id));
    await saveSkillsState(state);
    return { ok: true, message: `Installed ${installed.join(', ')}.`, installed };
  } finally {
    await fs.rm(tmp, { recursive: true, force: true }).catch(() => {});
  }
}

export async function setSkillEnabled(id, enabled) {
  const skills = await listSkills();
  const skill = skills.find((item) => item.id === id);
  if (!skill) {
    const err = new Error('Skill not found.');
    err.status = 404;
    throw err;
  }
  const state = await loadSkillsState();
  const disabled = new Set(state.disabled || []);
  if (enabled) disabled.delete(id);
  else disabled.add(id);
  state.disabled = [...disabled];
  await saveSkillsState(state);
  return { ok: true, id, enabled: Boolean(enabled) };
}

export async function uninstallSkill(id) {
  if (!/^[a-zA-Z0-9._-]+$/.test(String(id || ''))) {
    const err = new Error('Bad skill name.');
    err.status = 400;
    throw err;
  }
  const state = await loadSkillsState();
  const skills = await listSkills();
  const skill = skills.find((item) => item.id === id);
  if (!skill) {
    const err = new Error('Skill not found.');
    err.status = 404;
    throw err;
  }
  if (!skill.installed) {
    state.disabled = [...new Set([...(state.disabled || []), id])];
    await saveSkillsState(state);
    return { ok: true, removed: false, message: 'Bundled skill disabled. Bundled skills stay in the image.' };
  }
  const dir = path.resolve(paths.skillsDir, id);
  if (!dir.startsWith(path.resolve(paths.skillsDir) + path.sep)) {
    const err = new Error('Bad skill path.');
    err.status = 400;
    throw err;
  }
  await fs.rm(dir, { recursive: true, force: true });
  state.installed = (state.installed || []).filter((item) => item.id !== id);
  state.disabled = (state.disabled || []).filter((item) => item !== id);
  await saveSkillsState(state);
  return { ok: true, removed: true, message: `Removed ${id}.` };
}
