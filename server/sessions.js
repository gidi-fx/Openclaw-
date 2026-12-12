import { loadSessions, saveSessions } from './store.js';
import { newId, nowIso } from './util.js';

export const MAIN_SESSION = 'agent:main:main';

export async function listSessions() {
  const sessions = await loadSessions();
  return sessions
    .map((s) => ({
      id: s.id,
      title: s.title,
      channel: s.channel || 'webchat',
      agent: s.agent || 'main',
      createdAt: s.createdAt,
      updatedAt: s.updatedAt,
      messageCount: s.messages?.length || 0,
      model: s.model || '',
      provider: s.provider || '',
      tokens: s.tokens || 0,
      cost: s.cost || 0,
      preview: (s.messages || []).filter((m) => m.role === 'user').slice(-1)[0]?.content?.slice(0, 160) || '',
    }))
    .sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
}

export async function getSession(id = MAIN_SESSION, channel = 'webchat') {
  const sessions = await loadSessions();
  let session = sessions.find((s) => s.id === id);
  if (!session) {
    session = {
      id,
      title: 'Main session',
      agent: 'main',
      channel,
      createdAt: nowIso(),
      updatedAt: nowIso(),
      messages: [],
      tokens: 0,
      cost: 0,
    };
    sessions.push(session);
    await saveSessions(sessions);
  }
  return session;
}

export async function saveSession(session) {
  const sessions = await loadSessions();
  const index = sessions.findIndex((s) => s.id === session.id);
  session.updatedAt = nowIso();
  session.messages = (session.messages || []).slice(-200);
  if (session.messages.length && (!session.title || session.title === 'Main session')) {
    const firstUser = session.messages.find((m) => m.role === 'user');
    if (firstUser) session.title = firstUser.content.slice(0, 60);
  }
  if (index >= 0) sessions[index] = session;
  else sessions.push(session);
  await saveSessions(sessions);
  return session;
}

export async function createSession({ title, channel = 'webchat', agent = 'main' } = {}) {
  const session = {
    id: `agent:main:${newId()}`,
    title: title || 'New session',
    channel,
    agent,
    createdAt: nowIso(),
    updatedAt: nowIso(),
    messages: [],
    tokens: 0,
    cost: 0,
  };
  await saveSession(session);
  return session;
}

export async function deleteSession(id) {
  const sessions = await loadSessions();
  await saveSessions(sessions.filter((s) => s.id !== id));
}
