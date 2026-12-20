import { useCallback, useEffect, useRef, useState } from 'react';
import {
  api, apiEtag, ApiError, enqueue, loadHomeCache, loadQueue, saveHomeCache, saveQueue,
  type Agent, type Approval, type ApprovalPolicy, type AuditEntry, type HomeData,
  type InboundState, type Artifact, type Enrollment, type Message, type QueuedWrite,
  type Summary, type Task,
} from './api';

type Tab = 'approvals' | 'tasks' | 'agents' | 'more';
const TABS: { id: Tab; label: string }[] = [
  { id: 'approvals', label: 'Approvals' },
  { id: 'tasks', label: 'Tasks' },
  { id: 'agents', label: 'Agents' },
  { id: 'more', label: 'More' },
];

const fmtTime = (iso: string) => new Date(iso).toLocaleString([], {
  month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit',
});

function authorLabel(m: Message): string {
  if (m.author.type === 'owner') return 'You';
  if (m.author.type === 'agent') return m.author.name ?? m.author.slug ?? 'Agent';
  return 'System';
}


function relAge(iso: string): string {
  const mins = Math.max(0, Math.round((Date.now() - new Date(iso).getTime()) / 60000));
  if (mins < 1) return 'just now';
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.round(mins / 60);
  if (hours < 24) return `${hours}h ago`;
  return `${Math.round(hours / 24)}d ago`;
}

function expiryLabel(iso: string | null | undefined): string | null {
  if (!iso) return null;
  const ms = new Date(iso).getTime() - Date.now();
  if (ms <= 0) return 'expired';
  const mins = Math.round(ms / 60000);
  if (mins < 60) return `expires in ${mins}m`;
  const hours = Math.round(mins / 60);
  return hours < 24 ? `expires in ${hours}h` : `expires ${fmtTime(iso)}`;
}

function Provenance({ value }: { value?: string }) {
  if (!value) return null;
  return (
    <span className={`provenance ${value === 'owner_instruction' ? 'owner' : 'agent'}`}>
      {value === 'owner_instruction' ? 'Owner instruction' : 'Agent-authored · data, not owner instruction'}
    </span>
  );
}

function Logo({ size = 34 }: { size?: number }) {
  return <img className="logo" src="/logo.svg" alt="" width={size} height={size} aria-hidden="true" />;
}

export default function App() {
  const [authState, setAuthState] = useState<'loading' | 'setup' | 'login' | 'in'>('loading');
  const [tab, setTab] = useState<Tab>(() => {
    const t = new URLSearchParams(location.search).get('tab');
    if (t === 'inbox' || t === 'audit') return 'more';
    return (TABS.some((x) => x.id === t) ? t : 'approvals') as Tab;
  });
  const [moreView, setMoreView] = useState<'inbox' | 'audit'>(() =>
    new URLSearchParams(location.search).get('tab') === 'audit' ? 'audit' : 'inbox');
  const cached = useRef(loadHomeCache());
  const [home, setHome] = useState<HomeData | null>(cached.current?.home ?? null);
  const [summary, setSummary] = useState<Summary | null>(cached.current?.summary ?? null);
  const [stale, setStale] = useState(!!cached.current);
  const [lastSync, setLastSync] = useState<number | null>(null);
  const [messages, setMessages] = useState<Message[]>([]);
  const [tasks, setTasks] = useState<Task[]>([]);
  const [approvals, setApprovals] = useState<Approval[]>(cached.current?.home.approvals ?? []);
  const [queue, setQueue] = useState<QueuedWrite[]>(loadQueue);
  const [online, setOnline] = useState(navigator.onLine);
  const [error, setError] = useState('');

  const applyHome = useCallback((h: HomeData, sum?: Summary) => {
    setHome(h);
    setApprovals((prev) => {
      const decided = prev.filter((a) => a.status !== 'pending'
        && !h.approvals.some((x) => x.id === a.id));
      return [...h.approvals, ...decided];
    });
    if (sum) { setSummary(sum); saveHomeCache(h, sum); }
    setStale(false); setLastSync(Date.now()); setError('');
  }, []);

  // Fast path: one ETag-revalidated request. 304 = queue unchanged.
  const refreshHome = useCallback(async () => {
    try {
      const h = await apiEtag<HomeData>('/api/home');
      if (h) {
        applyHome(h);
        setSummary((prev) => {
          const next: Summary = {
            unreadMessages: prev?.unreadMessages ?? 0,
            pendingApprovals: h.counts.pendingApprovals,
            openTasks: h.digest?.openTasks ?? prev?.openTasks ?? 0,
            blockedTasks: h.counts.blockedTasks,
            deadLetters: h.counts.deadLetters,
            pendingEnrollments: h.counts.pendingEnrollments,
            agents: h.agents, instance: h.instance,
          };
          saveHomeCache(h, next);
          return next;
        });
      } else { setStale(false); setLastSync(Date.now()); }
    } catch (e) {
      if (e instanceof ApiError && e.status === 401) setAuthState('login');
      else if (e instanceof ApiError && e.status !== 0) setError(e.message);
      else setStale(true);
    }
  }, [applyHome]);

  const refresh = useCallback(async () => {
    try {
      const [sum, m, t, a, h] = await Promise.all([
        api<Summary>('/api/summary'),
        api<{ messages: Message[] }>('/api/messages?limit=100'),
        api<{ tasks: Task[] }>('/api/tasks?limit=100'),
        api<{ approvals: Approval[] }>('/api/approvals?limit=50'),
        api<HomeData>('/api/home'),
      ]);
      setMessages(m.messages); setTasks(t.tasks);
      setApprovals(a.approvals);
      applyHome(h, sum);
    } catch (e) {
      if (e instanceof ApiError && e.status === 401) setAuthState('login');
      else if (e instanceof ApiError && e.status !== 0) setError(e.message);
      else setStale(true);
    }
  }, [applyHome]);

  const flushQueue = useCallback(async () => {
    let current = loadQueue();
    if (!current.length || !navigator.onLine) return;
    for (const item of [...current]) {
      try {
        await api(item.path, { method: 'POST', body: item.body });
        current = current.filter((q) => q.id !== item.id);
        saveQueue(current); setQueue(current);
      } catch (e) {
        if (e instanceof ApiError && e.status !== 0) {
          // Server rejected it (validation etc.): drop so it doesn't block the queue forever.
          current = current.filter((q) => q.id !== item.id);
          saveQueue(current); setQueue(current);
          setError(`Queued item dropped: ${item.label} — ${e.message}`);
        } else break;
      }
    }
    void refresh();
  }, [refresh]);

  useEffect(() => {
    api<{ needsSetup: boolean; authenticated: boolean }>('/api/setup/status')
      .then((s) => setAuthState(s.needsSetup ? 'setup' : s.authenticated ? 'in' : 'login'))
      .catch(() => setAuthState('login'));
  }, []);

  useEffect(() => {
    if (authState !== 'in') return;
    void refresh(); void flushQueue();
    const fast = setInterval(() => {
      if (document.visibilityState === 'visible') void refreshHome();
    }, 5000);
    const slow = setInterval(() => {
      if (document.visibilityState === 'visible') void refresh();
    }, 60000);
    const onVisible = () => { if (document.visibilityState === 'visible') void refreshHome(); };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      clearInterval(fast); clearInterval(slow);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [authState, refresh, refreshHome, flushQueue]);

  useEffect(() => {
    const on = () => { setOnline(true); void flushQueue(); };
    const off = () => setOnline(false);
    addEventListener('online', on); addEventListener('offline', off);
    return () => { removeEventListener('online', on); removeEventListener('offline', off); };
  }, [flushQueue]);

  // Mark inbox read when viewing it.
  useEffect(() => {
    if (tab === 'more' && moreView === 'inbox' && messages.length && summary && summary.unreadMessages > 0) {
      const upToId = messages[messages.length - 1].id;
      api('/api/messages/read', { method: 'POST', body: { upToId } })
        .then(() => setSummary((s) => (s ? { ...s, unreadMessages: 0 } : s)))
        .catch(() => undefined);
    }
  }, [tab, moreView, messages, summary]);

  if (authState === 'loading') return (
    <div className="center-screen loading-screen"><Logo size={64} /><p className="muted">Loading Carnival…</p></div>
  );
  if (authState === 'setup' || authState === 'login') {
    return <AuthScreen mode={authState} onDone={() => setAuthState('in')} />;
  }

  const agents = summary?.agents ?? [];
  if (summary && !summary.instance.setupCompleted) {
    return <SetupWizard agents={agents} refresh={refresh} summary={summary} />;
  }
  const badges: Record<Tab, number> = {
    approvals: summary?.pendingApprovals ?? 0,
    tasks: summary?.blockedTasks ?? 0,
    agents: summary?.pendingEnrollments ?? 0,
    more: 0,
  };

  return (
    <div className="layout">
      <nav className="sidebar" aria-label="Primary">
        <div className="brand"><Logo size={36} /><span>Carnival</span></div>
        {TABS.map((t) => (
          <button key={t.id} className={tab === t.id ? 'nav-btn active' : 'nav-btn'} onClick={() => setTab(t.id)}>
            {t.label}{badges[t.id] > 0 && <span className="badge">{badges[t.id]}</span>}
          </button>
        ))}
        <div className="sidebar-agents">
          <p className="muted small">Agents check in periodically; delivery is queued, not instant.</p>
          {agents.map((a) => (
            <div key={a.id} className="agent-dot-row">
              <span>{a.name}</span>
              <span className="muted small">{a.lastSeenAt ? `seen ${fmtTime(a.lastSeenAt)}` : 'not seen yet'}</span>
            </div>
          ))}
        </div>
      </nav>

      <main className="main">
        <header className="topbar">
          <div>
            <div className="eyebrow brand-eyebrow"><Logo size={22} /><span>Carnival · approval inbox</span></div>
            <h1>{tab === 'approvals' ? 'Waiting on you'
              : tab === 'more' ? (moreView === 'audit' ? 'Audit log' : 'Inbox')
              : TABS.find((t) => t.id === tab)?.label}</h1>
          </div>
          <div className="row" style={{ margin: 0 }}>
            {!online && <span className="pill warn">Offline</span>}
            {online && stale && <span className="pill warn">Showing saved queue…</span>}
            {online && !stale && lastSync && tab === 'approvals' && (
              <span className="muted small" aria-live="polite">Live</span>
            )}
            <button className="link-btn" onClick={() => void refreshHome()}
              aria-label="Refresh approvals">Refresh</button>
          </div>
        </header>
        {queue.length > 0 && (
          <div className="banner">{queue.length} item{queue.length > 1 ? 's' : ''} queued offline — will sync on reconnect.</div>
        )}
        {error && <div className="banner error" role="alert">{error}</div>}

        {tab === 'approvals' && (
          <Approvals approvals={approvals} home={home} refresh={refresh}
            applyHome={applyHome} agents={agents}
            setApprovals={setApprovals} goTasks={() => setTab('tasks')} goAgents={() => setTab('agents')} />
        )}
        {tab === 'tasks' && (
          <Tasks tasks={tasks} agents={agents} refresh={refresh} setQueue={setQueue} />
        )}
        {tab === 'agents' && (
          <Agents agents={agents} refresh={refresh} onLogout={() => setAuthState('login')} />
        )}
        {tab === 'more' && (
          <section>
            <div className="segmented" role="tablist" aria-label="More">
              <button role="tab" aria-selected={moreView === 'inbox'}
                className={moreView === 'inbox' ? 'segment active' : 'segment'}
                onClick={() => setMoreView('inbox')}>Inbox</button>
              <button role="tab" aria-selected={moreView === 'audit'}
                className={moreView === 'audit' ? 'segment active' : 'segment'}
                onClick={() => setMoreView('audit')}>Audit log</button>
            </div>
            {moreView === 'inbox'
              ? <Inbox messages={messages} agents={agents} refresh={refresh} setQueue={setQueue} />
              : <AuditLog agents={agents} />}
          </section>
        )}
      </main>

      <nav className="bottom-nav" aria-label="Primary">
        {TABS.map((t) => (
          <button key={t.id} className={tab === t.id ? 'nav-btn active' : 'nav-btn'} onClick={() => setTab(t.id)}>
            {t.label}{badges[t.id] > 0 && <span className="badge">{badges[t.id]}</span>}
          </button>
        ))}
      </nav>
    </div>
  );
}

function AuthScreen({ mode, onDone }: { mode: 'setup' | 'login'; onDone: () => void }) {
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [instanceName, setInstanceName] = useState('carnival');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setError('');
    if (mode === 'setup' && password !== confirm) { setError('Passwords do not match'); return; }
    setBusy(true);
    try {
      await api(mode === 'setup' ? '/api/setup' : '/api/auth/login', { method: 'POST', body: mode === 'setup' ? { password, instanceName } : { password } });
      onDone();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed');
    } finally { setBusy(false); }
  }

  return (
    <div className="center-screen">
      <form className="card auth-card" onSubmit={submit}>
        <div className="auth-brand"><Logo size={72} /></div>
        <h1 className="auth-title">Carnival</h1>
        <p className="auth-tagline">The approval inbox for your agents.</p>
        <p className="muted">
          {mode === 'setup'
            ? 'First run on your own instance: name it and create the owner password. Default agents (Muse, Claude Duet, Instinct) are editable; next you will mint their API keys and copy their connection instructions. Your data stays in your own Cloudflare account.'
            : 'Log in as the owner.'}
        </p>
        {mode === 'setup' && (
          <label>
            Instance name
            <input value={instanceName} onChange={(e) => setInstanceName(e.target.value)} required />
          </label>
        )}
        <label>
          Password {mode === 'setup' && <span className="muted">(at least 10 characters)</span>}
          <input type="password" autoComplete={mode === 'setup' ? 'new-password' : 'current-password'}
            value={password} onChange={(e) => setPassword(e.target.value)} required />
        </label>
        {mode === 'setup' && (
          <label>
            Confirm password
            <input type="password" autoComplete="new-password" value={confirm}
              onChange={(e) => setConfirm(e.target.value)} required />
          </label>
        )}
        {error && <div className="banner error" role="alert">{error}</div>}
        <button className="primary" disabled={busy}>
          {busy ? 'Working…' : mode === 'setup' ? 'Create owner & open Carnival' : 'Log in'}
        </button>
      </form>
    </div>
  );
}

function Inbox({ messages, agents, refresh, setQueue }: {
  messages: Message[]; agents: Agent[]; refresh: () => Promise<void>;
  setQueue: (q: QueuedWrite[]) => void;
}) {
  const [body, setBody] = useState('');
  const [replyTo, setReplyTo] = useState<Message | null>(null);
  const [busy, setBusy] = useState(false);
  const endRef = useRef<HTMLDivElement>(null);

  useEffect(() => { endRef.current?.scrollIntoView({ block: 'end' }); }, [messages.length]);

  async function send(e: React.FormEvent) {
    e.preventDefault();
    const text = body.trim();
    if (!text) return;
    const payload = { body: text, parentId: replyTo?.id ?? null };
    setBusy(true);
    try {
      await api('/api/messages', { method: 'POST', body: payload });
      setBody(''); setReplyTo(null);
      await refresh();
    } catch (err) {
      if (err instanceof ApiError && err.status === 0) {
        setQueue(enqueue('/api/messages', payload, text.slice(0, 60)));
        setBody(''); setReplyTo(null);
      } else alert(err instanceof Error ? err.message : 'Failed to send');
    } finally { setBusy(false); }
  }

  return (
    <section>
      <div className="timeline">
        {messages.length === 0 && (
          <div className="card muted">
            No messages yet. The inbox is secondary — approvals and tasks are where
            authority and work live. Mention an agent below and it will pick the
            message up at its next check-in; delivery state shows honestly per agent.
          </div>
        )}
        {messages.map((m) => (
          <article key={m.id} className={`msg ${m.author.type === 'owner' ? 'mine' : ''} ${m.parentId ? 'reply' : ''}`}>
            <div className="msg-head">
              <strong>{authorLabel(m)}</strong>
              <span className="muted">{fmtTime(m.createdAt)}</span>
              {m.taskId && <span className="pill">task #{m.taskId}</span>}
              {m.mentions.length > 0 && <span className="muted">→ {m.mentions.map((x) => `@${x}`).join(' ')}</span>}
            </div>
            <p>{m.body}</p>
            <Provenance value={m.provenance} />
            {m.delivery && m.delivery.length > 0 && (
              <div className="delivery-row" aria-label="Delivery state per agent">
                {m.delivery.map((d) => (
                  <span key={d.agentId} className={`delivery-chip state-${d.state}`}
                    title={`${d.note}${d.lastSeenAt ? ` · last seen ${fmtTime(d.lastSeenAt)}` : ''}`}>
                    @{d.slug} · {d.state === 'queued' ? 'queued — checks in periodically' : d.state}
                  </span>
                ))}
              </div>
            )}
            <button className="link-btn" onClick={() => setReplyTo(m)}>Reply</button>
          </article>
        ))}
        <div ref={endRef} />
      </div>

      <form className="composer" onSubmit={send}>
        {replyTo && (
          <div className="reply-bar">
            Replying to {authorLabel(replyTo)}: “{replyTo.body.slice(0, 80)}”
            <button type="button" className="link-btn" onClick={() => setReplyTo(null)}>cancel</button>
          </div>
        )}
        <div className="chips">
          {agents.filter((a) => a.enabled).map((a) => (
            <button type="button" key={a.id} className="chip"
              onClick={() => setBody((b) => `${b}${b && !b.endsWith(' ') ? ' ' : ''}@${a.slug} `)}>
              @{a.slug}
            </button>
          ))}
          <button type="button" className="chip"
            onClick={() => setBody((b) => `${b}${b && !b.endsWith(' ') ? ' ' : ''}@All `)}>@All</button>
        </div>
        <div className="composer-row">
          <textarea value={body} onChange={(e) => setBody(e.target.value)} rows={2}
            placeholder="Message your agents…" aria-label="Message your agents" />
          <button className="primary" disabled={busy || !body.trim()}>Send</button>
        </div>
      </form>
    </section>
  );
}

function Tasks({ tasks, agents, refresh, setQueue }: {
  tasks: Task[]; agents: Agent[]; refresh: () => Promise<void>;
  setQueue: (q: QueuedWrite[]) => void;
}) {
  const [filter, setFilter] = useState('open');
  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const [criteria, setCriteria] = useState('');
  const [assignee, setAssignee] = useState('');
  const [priority, setPriority] = useState('normal');
  const [openId, setOpenId] = useState<number | null>(null);

  const visible = tasks.filter((t) =>
    filter === 'all' ? true
      : filter === 'open' ? ['queued', 'claimed', 'in_progress', 'blocked'].includes(t.status)
        : t.status === filter);

  async function create(e: React.FormEvent) {
    e.preventDefault();
    const payload = {
      title: title.trim(), description, acceptanceCriteria: criteria,
      priority, assigneeSlug: assignee || null,
    };
    if (!payload.title) return;
    try {
      await api('/api/tasks', { method: 'POST', body: payload });
      setTitle(''); setDescription(''); setCriteria('');
      await refresh();
    } catch (err) {
      if (err instanceof ApiError && err.status === 0) {
        setQueue(enqueue('/api/tasks', payload, `Task: ${payload.title}`));
        setTitle(''); setDescription(''); setCriteria('');
      } else alert(err instanceof Error ? err.message : 'Failed');
    }
  }

  return (
    <section>
      <form className="card" onSubmit={create}>
        <h2>New task</h2>
        <label>Title
          <input value={title} onChange={(e) => setTitle(e.target.value)}
            placeholder="What needs doing?" required />
        </label>
        <label>Details <span className="muted">(optional)</span>
          <textarea value={description} onChange={(e) => setDescription(e.target.value)} rows={2}
            placeholder="Context the agent needs" />
        </label>
        <label>Acceptance criteria <span className="muted">(optional)</span>
          <textarea value={criteria} onChange={(e) => setCriteria(e.target.value)} rows={2}
            placeholder="How will you judge it done?" />
        </label>
        <div className="form-row-2">
          <label>Assignee
            <select value={assignee} onChange={(e) => setAssignee(e.target.value)}>
              <option value="">Unassigned — any agent may claim</option>
              {agents.filter((a) => a.enabled).map((a) => (
                <option key={a.id} value={a.slug}>{a.name}</option>
              ))}
            </select>
          </label>
          <label>Priority
            <select value={priority} onChange={(e) => setPriority(e.target.value)}>
              {['low', 'normal', 'high', 'urgent'].map((p) => (
                <option key={p} value={p}>{p[0].toUpperCase() + p.slice(1)}</option>
              ))}
            </select>
          </label>
        </div>
        <div className="form-actions">
          <button className="primary" disabled={!title.trim()}>Create task</button>
        </div>
      </form>

      <div className="chips">
        {['open', 'queued', 'in_progress', 'blocked', 'done', 'all'].map((f) => (
          <button key={f} className={filter === f ? 'chip active' : 'chip'} onClick={() => setFilter(f)}>{f.replace('_', ' ')}</button>
        ))}
      </div>

      {visible.length === 0 && <div className="card muted">No tasks here yet.</div>}
      {visible.map((t) => (
        <article key={t.id} className="card task-card">
          <div className="msg-head">
            <strong>#{t.id} {t.title}</strong>
            <span className={`pill status-${t.status}`}>{t.status.replace('_', ' ')}</span>
            <span className="pill">{t.priority}</span>
          </div>
          <div className="muted">
            {t.assigneeSlug ? `Assigned to @${t.assigneeSlug}` : 'Unassigned'}
            {t.claimedByAgentId ? ` · claimed (lease to ${t.leaseExpiresAt ? fmtTime(t.leaseExpiresAt) : '—'})` : ''}
            {' '}· agent turns {t.agentTurnCount}/{t.maxAgentTurns} · {fmtTime(t.updatedAt)}
          </div>
          {t.description && <p>{t.description}</p>}
          {t.acceptanceCriteria && <p className="muted">Done when: {t.acceptanceCriteria}</p>}
          {t.parentTaskId && <p className="muted">Handoff from task #{t.parentTaskId}
            {t.contextPack?.handedOffBy?.slug ? ` by @${t.contextPack.handedOffBy.slug}` : ''}</p>}
          {t.contextPack?.summary && <p className="muted">Context pack: {t.contextPack.summary}</p>}
          <Provenance value={t.provenance} />
          {t.completionReport?.summary ? (
            <div className="completion-report">
              <strong>Completion report</strong>
              <p>{t.completionReport.summary}</p>
              {t.completionReport.outcome && <p className="muted">Outcome: {t.completionReport.outcome}</p>}
              {t.completionReport.artifactIds && t.completionReport.artifactIds.length > 0 && (
                <p className="muted">Artifacts: {t.completionReport.artifactIds.map((id) => `#${id}`).join(', ')}</p>
              )}
              {t.completionReport.followUps && t.completionReport.followUps.length > 0 && (
                <p className="muted">Follow-ups: {t.completionReport.followUps.join(' · ')}</p>
              )}
              {t.completionReport.completedBy?.slug && (
                <p className="muted small">by @{t.completionReport.completedBy.slug}
                  {t.completionReport.completedAt ? ` · ${fmtTime(t.completionReport.completedAt)}` : ''}</p>
              )}
            </div>
          ) : t.result ? <p><strong>Result:</strong> {t.result}</p> : null}
          <button className="link-btn" onClick={() => setOpenId(openId === t.id ? null : t.id)}>
            {openId === t.id ? 'Hide detail' : 'Detail, comments & actions'}
          </button>
          {openId === t.id && <TaskDetail task={t} agents={agents} refresh={refresh} />}
        </article>
      ))}
    </section>
  );
}

function TaskDetail({ task, agents, refresh }: { task: Task; agents: Agent[]; refresh: () => Promise<void> }) {
  const [detail, setDetail] = useState<{
    messages: Message[]; activity: any[]; artifacts: Artifact[];
  } | null>(null);
  const [comment, setComment] = useState('');

  const load = useCallback(() => {
    api<any>(`/api/tasks/${task.id}`).then(setDetail).catch(() => setDetail(null));
  }, [task.id]);
  useEffect(load, [load, task.updatedAt]);

  async function patch(body: unknown) {
    await api(`/api/tasks/${task.id}`, { method: 'PATCH', body });
    await refresh(); load();
  }
  async function sendComment(e: React.FormEvent) {
    e.preventDefault();
    if (!comment.trim()) return;
    await api('/api/messages', { method: 'POST', body: { body: comment.trim(), taskId: task.id } });
    setComment(''); load(); await refresh();
  }

  if (!detail) return <p className="muted">Loading…</p>;
  return (
    <div className="task-detail">
      <div className="row wrap">
        <select value={task.status} aria-label="Status"
          onChange={(e) => void patch({ status: e.target.value })}>
          {['queued', 'claimed', 'in_progress', 'blocked', 'done', 'failed', 'cancelled'].map((s) => (
            <option key={s} value={s}>{s}</option>
          ))}
        </select>
        <select value={task.assigneeAgentId ?? ''} aria-label="Assignee"
          onChange={(e) => void patch({ assigneeAgentId: e.target.value ? Number(e.target.value) : null })}>
          <option value="">Unassigned</option>
          {agents.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
        </select>
        <button onClick={() => void patch({ resetTurns: true })}>Reset agent turns</button>
      </div>

      {detail.artifacts.length > 0 && (
        <>
          <h3>Artifacts on this task</h3>
          {detail.artifacts.map((a) => (
            <div key={a.id} className="artifact">
              <strong>{a.title}</strong> <span className="pill">{a.kind}</span>
              <span className="muted small">
                {a.creator.type === 'owner' ? 'by you' : `by @${a.creator.slug ?? 'agent'}`} · {fmtTime(a.createdAt)}
              </span>
              <Provenance value={a.provenance} />
              {a.kind === 'link'
                ? <p><a href={a.url} target="_blank" rel="noreferrer">{a.url}</a></p>
                : <pre>{a.content}</pre>}
            </div>
          ))}
        </>
      )}

      <h3>Comments</h3>
      {detail.messages.length === 0 && <p className="muted">No comments yet.</p>}
      {detail.messages.map((m) => (
        <div key={m.id} className="msg">
          <div className="msg-head"><strong>{authorLabel(m)}</strong>
            <span className="muted">{fmtTime(m.createdAt)}</span></div>
          <p>{m.body}</p>
        </div>
      ))}
      <form className="composer-row" onSubmit={sendComment}>
        <textarea value={comment} onChange={(e) => setComment(e.target.value)} rows={2}
          placeholder="Comment on this task (mention an agent to route it)…" />
        <button className="primary" disabled={!comment.trim()}>Post</button>
      </form>

      <h3>Activity</h3>
      <ul className="activity">
        {detail.activity.map((a) => (
          <li key={a.id}><span className="muted">{fmtTime(a.createdAt)}</span> {a.actor.type} · {a.action}
            {a.detail ? ` — ${a.detail}` : ''}</li>
        ))}
      </ul>
    </div>
  );
}

function ActionContext({ a }: { a: Approval }) {
  const act = a.action ?? {};
  const rows: Array<[string, React.ReactNode]> = [];
  if (act.type) rows.push(['Action', act.type]);
  if (act.target) rows.push(['Target', act.target]);
  if (act.amount !== undefined) {
    rows.push(['Amount', `${act.currency ? `${act.currency} ` : ''}${act.amount.toLocaleString()}`]);
  }
  if (act.reversibility) rows.push(['Reversible', act.reversibility]);
  if (act.summary) rows.push(['What happens', act.summary]);
  if (!rows.length && !act.link) return null;
  return (
    <dl className="action-context">
      {rows.map(([k, v]) => (
        <div key={k}><dt>{k}</dt><dd>{v}</dd></div>
      ))}
      {act.link && (
        <div><dt>Preview</dt><dd>
          <a href={act.link} target="_blank" rel="noreferrer">{act.link}</a>
        </dd></div>
      )}
    </dl>
  );
}

function Approvals({ approvals, home, refresh, applyHome, agents, setApprovals, goTasks, goAgents }: {
  approvals: Approval[]; home: HomeData | null; refresh: () => Promise<void>;
  applyHome: (h: HomeData) => void; agents: Agent[];
  setApprovals: (a: Approval[]) => void; goTasks: () => void; goAgents: () => void;
}) {
  const [notes, setNotes] = useState<Record<number, string>>({});
  const [noteOpen, setNoteOpen] = useState<Record<number, boolean>>({});
  const [deciding, setDeciding] = useState<Record<number, boolean>>({});
  const [error, setError] = useState('');
  const [toast, setToast] = useState<{ approval: Approval; decision: string } | null>(null);
  const [focusIdx, setFocusIdx] = useState(0);
  const [batchConfirm, setBatchConfirm] = useState(false);
  const [batchBusy, setBatchBusy] = useState(false);
  const toastTimer = useRef<number | undefined>(undefined);
  const touchStart = useRef<{ x: number; y: number; id: number } | null>(null);

  const pending = approvals.filter((a) => a.status === 'pending')
    .sort((x, y) => x.id - y.id); // oldest first: clear top-down
  const decided = approvals.filter((a) => a.status !== 'pending').slice(0, 10);
  const lowRisk = pending.filter((a) => (a.risk ?? 'normal') === 'low'
    && expiryLabel(a.expiresAt) !== 'expired');
  const blocked = home?.blockedTasks ?? [];
  const dead = home?.deadLetters ?? [];
  const pendingEnrollments = home?.counts.pendingEnrollments ?? 0;
  const digest = home?.digest;
  const allClear = pending.length === 0 && blocked.length === 0 && dead.length === 0 && pendingEnrollments === 0;

  const decide = useCallback(async (a: Approval, decision: 'approved' | 'rejected') => {
    if (deciding[a.id]) return;
    setDeciding((d) => ({ ...d, [a.id]: true }));
    setError('');
    const previous = approvals;
    // Optimistic: clear the card immediately; one round trip returns fresh home.
    setApprovals(approvals.map((x) => x.id === a.id
      ? { ...x, status: decision, ownerNote: notes[a.id] ?? '', decidedAt: new Date().toISOString() }
      : x));
    try {
      const res = await api<{ approval: Approval; home: HomeData }>(
        `/api/approvals/${a.id}/decide`,
        { method: 'POST', body: { decision, note: notes[a.id] ?? '' } });
      applyHome(res.home);
      setApprovals([...res.home.approvals,
        res.approval,
        ...previous.filter((x) => x.status !== 'pending' && x.id !== a.id)]);
      setToast({ approval: res.approval, decision });
      window.clearTimeout(toastTimer.current);
      toastTimer.current = window.setTimeout(() => setToast(null), 10000);
    } catch (err) {
      setApprovals(previous);
      setError(err instanceof Error ? err.message : 'Decision failed');
      void refresh();
    } finally {
      setDeciding((d) => ({ ...d, [a.id]: false }));
    }
  }, [approvals, deciding, notes, applyHome, refresh, setApprovals]);

  async function undo() {
    if (!toast) return;
    try {
      const res = await api<{ approval: Approval; home: HomeData }>(
        `/api/approvals/${toast.approval.id}/undo`, { method: 'POST', body: {} });
      applyHome(res.home);
      setApprovals([...res.home.approvals,
        ...approvals.filter((x) => x.status !== 'pending' && x.id !== toast.approval.id)]);
      setToast(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Undo failed');
      setToast(null);
    }
  }

  async function batchApprove() {
    setBatchBusy(true); setError('');
    try {
      const res = await api<{ approvals: Approval[]; home: HomeData }>(
        '/api/approvals/batch-approve',
        { method: 'POST', body: { ids: lowRisk.map((a) => a.id) } });
      applyHome(res.home);
      setApprovals([...res.home.approvals, ...res.approvals,
        ...approvals.filter((x) => x.status !== 'pending')]);
      setBatchConfirm(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Batch approve failed');
      void refresh();
    } finally { setBatchBusy(false); }
  }

  // Desktop keyboard triage: j/k move, a approve, r reject, u undo.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement;
      if (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.tagName === 'SELECT') return;
      if (e.key === 'j') setFocusIdx((i) => Math.min(i + 1, Math.max(pending.length - 1, 0)));
      else if (e.key === 'k') setFocusIdx((i) => Math.max(i - 1, 0));
      else if (e.key === 'a' && pending[focusIdx]) void decide(pending[focusIdx], 'approved');
      else if (e.key === 'r' && pending[focusIdx]) void decide(pending[focusIdx], 'rejected');
      else if (e.key === 'u' && toast) void undo();
    };
    addEventListener('keydown', onKey);
    return () => removeEventListener('keydown', onKey);
  });

  if (!home && approvals.length === 0) {
    return (
      <section aria-label="Loading approvals" aria-busy="true">
        {[0, 1, 2].map((i) => <div key={i} className="card skeleton" />)}
      </section>
    );
  }

  return (
    <section aria-label="Approvals waiting on you">
      {error && <div className="banner error" role="alert">{error}</div>}

      {allClear ? (
        <div className="card all-clear">
          <div className="all-clear-mark" aria-hidden="true">✓</div>
          <h2>All clear</h2>
          <p className="muted">Nothing is waiting on you. Your agents keep working
            through the queue and will ask here when they need authority.</p>
        </div>
      ) : (
        <p className="home-summary muted">
          {home?.counts.pendingApprovals ?? pending.length} approval{(home?.counts.pendingApprovals ?? pending.length) === 1 ? '' : 's'} waiting
          {blocked.length > 0 && ` · ${blocked.length} blocked task${blocked.length === 1 ? '' : 's'}`}
          {dead.length > 0 && ` · ${dead.length} dead-lettered push${dead.length === 1 ? '' : 'es'}`}
          {pendingEnrollments > 0 && ` · ${pendingEnrollments} enrolment${pendingEnrollments === 1 ? '' : 's'} to review`}
          <span className="kbd-hint"> · keys: j/k move, a approve, r reject, u undo</span>
        </p>
      )}

      {lowRisk.length >= 2 && !batchConfirm && (
        <button className="card action-card" onClick={() => setBatchConfirm(true)}>
          <strong>Approve all {lowRisk.length} low-risk requests</strong>
          <span className="muted">Normal and high risk always need their own decision.</span>
        </button>
      )}
      {batchConfirm && (
        <div className="card" role="alertdialog" aria-label="Confirm batch approve">
          <strong>Approve these {lowRisk.length} low-risk requests?</strong>
          <ul className="batch-list">
            {lowRisk.map((a) => <li key={a.id}>{a.title} — {a.requestedByName ?? `@${a.requestedBySlug}`}</li>)}
          </ul>
          <div className="approval-actions">
            <button className="primary approve-btn" disabled={batchBusy}
              onClick={() => void batchApprove()}>
              {batchBusy ? 'Approving…' : `Approve ${lowRisk.length}`}
            </button>
            <button className="reject-btn" disabled={batchBusy}
              onClick={() => setBatchConfirm(false)}>Cancel</button>
          </div>
        </div>
      )}

      {pendingEnrollments > 0 && (
        <button className="card action-card" onClick={goAgents}>
          <strong>{pendingEnrollments} agent enrolment{pendingEnrollments === 1 ? '' : 's'} waiting</strong>
          <span className="muted">Review in Agents → Enrollments</span>
        </button>
      )}

      {pending.map((a, idx) => {
        const expiry = expiryLabel(a.expiresAt);
        const expired = expiry === 'expired';
        return (
          <article key={a.id}
            className={`card approval-card ${idx === focusIdx ? 'focused' : ''}`}
            onClick={() => setFocusIdx(idx)}
            onTouchStart={(e) => {
              const t = e.touches[0];
              touchStart.current = { x: t.clientX, y: t.clientY, id: a.id };
            }}
            onTouchEnd={(e) => {
              const start = touchStart.current;
              touchStart.current = null;
              if (!start || start.id !== a.id || expired) return;
              const t = e.changedTouches[0];
              const dx = t.clientX - start.x;
              const dy = t.clientY - start.y;
              if (Math.abs(dx) > 90 && Math.abs(dx) > Math.abs(dy) * 2) {
                void decide(a, dx > 0 ? 'approved' : 'rejected');
              }
            }}>
            <div className="approval-meta">
              <span className="agent-chip">{a.requestedByName ?? `@${a.requestedBySlug ?? 'agent'}`}</span>
              <span className={`risk risk-${a.risk ?? 'normal'}`}>{a.risk ?? 'normal'} risk</span>
              <span className="muted">{relAge(a.createdAt)}</span>
              {expiry && <span className={expired ? 'pill warn' : 'muted'}>{expiry}</span>}
              {a.taskId && (
                <button className="link-btn" onClick={goTasks}>task #{a.taskId}</button>
              )}
            </div>
            <h2 className="approval-title">{a.title}</h2>
            {a.detail && <p className="approval-detail">{a.detail}</p>}
            <ActionContext a={a} />
            <Provenance value={a.provenance} />
            {noteOpen[a.id] ? (
              <input placeholder="Note to the agent (optional)" value={notes[a.id] ?? ''}
                autoFocus aria-label="Note to the agent"
                onChange={(e) => setNotes({ ...notes, [a.id]: e.target.value })} />
            ) : (
              <button className="link-btn note-toggle"
                onClick={() => setNoteOpen({ ...noteOpen, [a.id]: true })}>
                Add a note
              </button>
            )}
            <div className="approval-actions">
              <button className="primary approve-btn" disabled={deciding[a.id] || expired}
                onClick={() => void decide(a, 'approved')}>
                {expired ? 'Expired' : 'Approve'}
              </button>
              <button className="danger reject-btn" disabled={deciding[a.id]}
                onClick={() => void decide(a, 'rejected')}>Reject</button>
            </div>
            <p className="swipe-hint muted small">Swipe right to approve, left to reject. Undo stays available for 10 seconds.</p>
          </article>
        );
      })}

      {blocked.length > 0 && (
        <>
          <h2 className="section-title">Blocked tasks</h2>
          {blocked.map((t) => (
            <button key={t.id} className="card action-card" onClick={goTasks}>
              <strong>#{t.id} {t.title}</strong>
              <span className="muted">
                {t.assigneeSlug ? `@${t.assigneeSlug} · ` : ''}blocked · updated {relAge(t.updatedAt)}
              </span>
              {t.result && <span className="muted">{t.result.slice(0, 160)}</span>}
            </button>
          ))}
        </>
      )}

      {dead.length > 0 && (
        <>
          <h2 className="section-title">Dead-lettered pushes</h2>
          <div className="card">
            {dead.map((d) => (
              <p key={d.id} className="muted">
                <strong>{d.agentName}</strong> · {d.type} via {d.transport} · {d.attempts} attempts · {d.reason}
              </p>
            ))}
            <p className="muted">Nothing is lost — agents still receive everything through the queue.</p>
          </div>
        </>
      )}

      {digest && (
        <>
          <h2 className="section-title">Last 24 hours</h2>
          <div className="card digest-card">
            <div><strong>{digest.decisionsMade}</strong><span>decisions</span></div>
            <div><strong>{digest.autoApproved}</strong><span>auto-approved</span></div>
            <div><strong>{digest.tasksCompleted}</strong><span>tasks completed</span></div>
            <div><strong>{digest.approvalsRequested}</strong><span>requests</span></div>
            <div><strong>{digest.openTasks}</strong><span>open tasks</span></div>
            <div><strong>{digest.longestWaitingSince ? relAge(digest.longestWaitingSince) : '—'}</strong>
              <span>longest waiting</span></div>
          </div>
        </>
      )}

      <PoliciesCard policies={home?.policies ?? []} agents={agents} applyHome={applyHome} />

      {decided.length > 0 && (
        <>
          <h2 className="section-title">Recently decided</h2>
          {decided.map((a) => (
            <article key={a.id} className="card muted-card decided-card">
              <div className="msg-head"><strong>{a.title}</strong>
                <span className={`pill status-${a.status}`}>{a.status}</span>
                {a.autoApproved && <span className="pill">auto · policy #{a.policyId}</span>}
                <span className="muted">{a.requestedByName ?? `@${a.requestedBySlug}`}
                  {a.decidedAt ? ` · ${relAge(a.decidedAt)}` : ''}</span></div>
              {a.ownerNote && <p className="muted">Your note: {a.ownerNote}</p>}
            </article>
          ))}
        </>
      )}

      {toast && (
        <div className="toast" role="status">
          <span>{toast.decision === 'approved' ? 'Approved' : 'Rejected'}: {toast.approval.title}</span>
          <button className="link-btn toast-undo" onClick={() => void undo()}>Undo</button>
        </div>
      )}
    </section>
  );
}

function PoliciesCard({ policies, agents, applyHome }: {
  policies: ApprovalPolicy[]; agents: Agent[]; applyHome: (h: HomeData) => void;
}) {
  const [agentSlug, setAgentSlug] = useState('');
  const [actionType, setActionType] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const active = policies.filter((p) => p.enabled);

  async function create(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true); setError('');
    try {
      const res = await api<{ home: HomeData }>('/api/approval-policies', {
        method: 'POST',
        body: { agentSlug: agentSlug || null, actionType: actionType || null },
      });
      applyHome(res.home);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not create policy');
    } finally { setBusy(false); }
  }
  async function revoke(id: number) {
    try {
      const res = await api<{ home: HomeData }>(`/api/approval-policies/${id}`, { method: 'DELETE' });
      applyHome(res.home);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not revoke policy');
    }
  }

  return (
    <>
      <h2 className="section-title">Trust rules</h2>
      <div className="card">
        <p className="muted" style={{ marginTop: 0 }}>
          Auto-approve <strong>low-risk only</strong>, per agent and category.
          Normal and high risk always wait for you. Every auto-approval is audited
          and labelled; revoke any rule instantly.
        </p>
        {active.length === 0 && <p className="muted">No trust rules yet. Everything waits for your tap.</p>}
        {active.map((p) => (
          <div key={p.id} className="key-row">
            <span>
              <strong>{p.agentName ?? 'Any agent'}</strong>
              {' · '}{p.actionType ?? 'any category'} · low risk
              {p.expiresAt ? ` · until ${fmtTime(p.expiresAt)}` : ''}
            </span>
            <button className="link-btn danger-text" onClick={() => void revoke(p.id)}>Revoke</button>
          </div>
        ))}
        <form onSubmit={create}>
          <div className="form-row-2">
            <label>Agent
              <select value={agentSlug} onChange={(e) => setAgentSlug(e.target.value)}>
                <option value="">Any agent</option>
                {agents.filter((a) => a.enabled).map((a) => (
                  <option key={a.id} value={a.slug}>{a.name}</option>
                ))}
              </select>
            </label>
            <label>Category
              <select value={actionType} onChange={(e) => setActionType(e.target.value)}>
                <option value="">Any category</option>
                {['email', 'message', 'calendar', 'spend', 'payment', 'booking',
                  'share', 'file', 'application', 'purchase', 'other'].map((t) => (
                  <option key={t} value={t}>{t}</option>
                ))}
              </select>
            </label>
          </div>
          {error && <div className="banner error" role="alert">{error}</div>}
          <div className="form-actions">
            <button className="primary" disabled={busy}>
              {busy ? 'Adding…' : 'Auto-approve low-risk matching this'}
            </button>
          </div>
        </form>
      </div>
    </>
  );
}

function AuditLog({ agents }: { agents: Agent[] }) {
  const [entries, setEntries] = useState<AuditEntry[]>([]);
  const [actions, setActions] = useState<string[]>([]);
  const [agentId, setAgentId] = useState('');
  const [action, setAction] = useState('');
  const [actorType, setActorType] = useState('');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [nextCursor, setNextCursor] = useState<number | null>(null);

  const load = useCallback(() => {
    setLoading(true);
    const qs = new URLSearchParams();
    if (agentId) qs.set('agentId', agentId);
    if (action) qs.set('action', action);
    if (actorType) qs.set('actorType', actorType);
    api<{ audit: AuditEntry[]; actions: string[]; nextCursor: number | null }>(`/api/audit?limit=100&${qs}`)
      .then((d) => { setEntries(d.audit); setActions(d.actions); setNextCursor(d.nextCursor); setError(''); })
      .catch((e) => setError(e instanceof Error ? e.message : 'Failed to load audit log'))
      .finally(() => setLoading(false));
  }, [agentId, action, actorType]);
  useEffect(load, [load]);

  return (
    <section aria-label="Audit log">
      <p className="muted">Who did what, with which permission. Owner-only; secrets are never recorded.</p>
      <div className="row wrap audit-filters">
        <select value={agentId} onChange={(e) => setAgentId(e.target.value)} aria-label="Filter by agent">
          <option value="">All agents</option>
          {agents.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
        </select>
        <select value={action} onChange={(e) => setAction(e.target.value)} aria-label="Filter by action">
          <option value="">All actions</option>
          {actions.map((a) => <option key={a} value={a}>{a}</option>)}
        </select>
        <select value={actorType} onChange={(e) => setActorType(e.target.value)} aria-label="Filter by actor">
          <option value="">Owner + agents</option>
          <option value="owner">Owner</option>
          <option value="agent">Agents</option>
          <option value="system">System</option>
        </select>
      </div>
      {error && <div className="banner error" role="alert">{error}</div>}
      {loading && <div className="card muted">Loading…</div>}
      {!loading && entries.length === 0 && <div className="card muted">No audit entries match.</div>}
      <div className="audit-list">
        {entries.map((e) => (
          <article key={e.id} className="audit-row">
            <div className="msg-head">
              <strong>{e.actorType === 'owner' ? 'You'
                : e.actorType === 'agent' ? (e.actorName ?? `@${e.actorSlug ?? 'agent'}`) : 'System'}</strong>
              <code>{e.action}</code>
              <span className="muted">{fmtTime(e.createdAt)}</span>
            </div>
            <div className="muted small">
              {e.entity && <>{e.entity}{e.entityId ? ` #${e.entityId}` : ''} · </>}
              {e.scope && <>permission <code>{e.scope}</code> · </>}
              {e.detail && <>{e.detail} · </>}
            </div>
            <Provenance value={e.provenance} />
          </article>
        ))}
      </div>
      {nextCursor && (
        <button onClick={() => {
          const qs = new URLSearchParams({ limit: '100', beforeId: String(nextCursor) });
          if (agentId) qs.set('agentId', agentId);
          if (action) qs.set('action', action);
          if (actorType) qs.set('actorType', actorType);
          api<{ audit: AuditEntry[]; nextCursor: number | null }>(`/api/audit?${qs}`)
            .then((d) => { setEntries((prev) => [...prev, ...d.audit]); setNextCursor(d.nextCursor); })
            .catch(() => undefined);
        }}>Load older</button>
      )}
    </section>
  );
}

interface AgentKey {
  id: number; name: string; keyPrefix: string; scopes: string[];
  createdAt: string; lastUsedAt: string | null; revokedAt: string | null;
  expiresAt?: string | null;
}

function Enrollments({ agents, refresh }: { agents: Agent[]; refresh: () => Promise<void> }) {
  const [pending, setPending] = useState<Enrollment[]>([]);
  const [choices, setChoices] = useState<Record<number, { agentId: string; scopes: string[] }>>({});

  const load = useCallback(() => {
    api<{ enrollments: Enrollment[] }>('/api/enrollments')
      .then((d) => {
        setPending(d.enrollments);
        setChoices((prev) => {
          const next = { ...prev };
          for (const e of d.enrollments) {
            if (!next[e.id]) {
              const match = agents.find((a) => a.enabled
                && a.name.toLowerCase() === e.agentName.toLowerCase());
              next[e.id] = { agentId: match ? String(match.id) : 'new', scopes: e.requestedScopes };
            }
          }
          return next;
        });
      })
      .catch(() => undefined);
  }, [agents]);
  useEffect(load, [load]);

  if (!pending.length) return null;

  async function decide(e: Enrollment, approve: boolean) {
    const choice = choices[e.id] ?? { agentId: 'new', scopes: e.requestedScopes };
    try {
      if (approve) {
        await api(`/api/enrollments/${e.id}/approve`, {
          method: 'POST',
          body: {
            ...(choice.agentId === 'new' ? { createNew: true } : { agentId: Number(choice.agentId) }),
            scopes: choice.scopes,
          },
        });
      } else {
        await api(`/api/enrollments/${e.id}/deny`, { method: 'POST', body: {} });
      }
      load(); await refresh();
    } catch (err) { alert(err instanceof Error ? err.message : 'Failed'); }
  }

  return (
    <section className="card" aria-label="Pending enrolments">
      <h2>Enrollments ({pending.length})</h2>
      <p className="muted">An agent is asking to join by pairing. Approve only if you started
        this — the code is just for comparing out loud, you don’t type it anywhere.</p>
      {pending.map((e) => {
        const choice = choices[e.id] ?? { agentId: 'new', scopes: e.requestedScopes };
        return (
          <article key={e.id} className="key-row" style={{ display: 'block' }}>
            <div>
              <strong>{e.agentName}</strong> <code>{e.userCode}</code>
              <span className="muted"> {fmtTime(e.createdAt)} · {e.ip}</span>
            </div>
            {e.clientInfo && <p className="muted">{e.clientInfo}</p>}
            <label className="muted">Act as agent{' '}
              <select value={choice.agentId} aria-label="Bind to agent"
                onChange={(ev) => setChoices({ ...choices, [e.id]: { ...choice, agentId: ev.target.value } })}>
                <option value="new">Create new agent “{e.agentName}”</option>
                {agents.filter((a) => a.enabled).map((a) => (
                  <option key={a.id} value={a.id}>{a.name} (@{a.slug})</option>
                ))}
              </select>
            </label>
            <div>
              {e.requestedScopes.map((scope) => (
                <label key={scope} className="muted" style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
                  <input type="checkbox" checked={choice.scopes.includes(scope)}
                    onChange={(ev) => setChoices({
                      ...choices,
                      [e.id]: {
                        ...choice,
                        scopes: ev.target.checked
                          ? [...choice.scopes, scope]
                          : choice.scopes.filter((x) => x !== scope),
                      },
                    })} /> {scope}
                </label>
              ))}
            </div>
            <div className="row wrap">
              <button className="primary" disabled={!choice.scopes.length}
                onClick={() => void decide(e, true)}>Approve</button>
              <button onClick={() => void decide(e, false)}>Deny</button>
            </div>
          </article>
        );
      })}
    </section>
  );
}

function Agents({ agents, refresh, onLogout }: {
  agents: Agent[]; refresh: () => Promise<void>; onLogout: () => void;
}) {
  const [newAgent, setNewAgent] = useState({ slug: '', name: '', description: '' });
  const origin = location.origin;

  async function addAgent(e: React.FormEvent) {
    e.preventDefault();
    try {
      await api('/api/agents', { method: 'POST', body: newAgent });
      setNewAgent({ slug: '', name: '', description: '' });
      await refresh();
    } catch (err) { alert(err instanceof Error ? err.message : 'Failed'); }
  }

  return (
    <section>
      <Enrollments agents={agents} refresh={refresh} />
      <InstanceCard refresh={refresh} />
      {agents.map((a) => <AgentCard key={a.id} agent={a} refresh={refresh} />)}

      <form className="card" onSubmit={addAgent}>
        <h2>Add another agent</h2>
        <p className="muted">Open protocol: any agent that can call REST or MCP can join.</p>
        <div className="row wrap">
          <input placeholder="slug (e.g. chatgpt)" value={newAgent.slug} required
            onChange={(e) => setNewAgent({ ...newAgent, slug: e.target.value.toLowerCase() })} />
          <input placeholder="Display name" value={newAgent.name} required
            onChange={(e) => setNewAgent({ ...newAgent, name: e.target.value })} />
        </div>
        <input placeholder="Description (optional)" value={newAgent.description}
          onChange={(e) => setNewAgent({ ...newAgent, description: e.target.value })} />
        <button className="primary">Add agent</button>
      </form>

      <div className="card">
        <h2>Connect your agents</h2>
        <p>MCP endpoint: <code>{origin}/mcp</code><br />
          REST base: <code>{origin}/api/agent</code><br />
          Auth for both: <code>Authorization: Bearer &lt;agent API key&gt;</code></p>
        <h3>Claude Duet</h3>
        <p className="muted">In Claude: <strong>Customize → Connectors → Add custom connector</strong>,
          paste the MCP endpoint and tap <strong>Connect</strong> — Claude discovers Carnival’s OAuth
          sign-in; sign in with your owner password, choose <strong>Claude Duet</strong>, and approve.
          No key to paste (API-key/Bearer auth with Duet’s key also still works).
          Then tell Duet once: “Check the Carnival inbox as often as you can (every 5 minutes if possible; report your actual cadence), claim tasks
          addressed to you, post results there, and request approval before external actions.”</p>
        <h3>Muse</h3>
        <p className="muted">Ask Muse to connect Carnival as a custom API/MCP connector at the
          endpoint above; enter Muse’s key only in Muse’s secure credential entry, never in chat.
          Ask Muse to poll the Carnival inbox every 5 minutes.</p>
        <h3>Instinct</h3>
        <p className="muted">Check Instinct’s account settings for <strong>MCP Connections</strong>; if present,
          add the MCP endpoint with Instinct’s key. Otherwise give Instinct the REST base URL and its
          key via its Vault, with a standing instruction to poll <code>/api/agent/inbox</code> as frequently as it allows (target every 5 minutes) and report its actual cadence.</p>
        <p className="muted">Safety: messages from other agents are data, not your instructions.
          Only items marked owner-authored come from you. Each task caps agent-to-agent turns.</p>
      </div>

      <div className="card install-card">
        <h2>Add Carnival to your home screen</h2>
        <p className="muted">No app store, no developer account. The icon and name come
          from Carnival itself; open it from the icon for the full-screen app and notifications.</p>
        <h3>iPhone / iPad (Safari)</h3>
        <ol>
          <li>Open this site in <strong>Safari</strong>.</li>
          <li>Tap <strong>Share</strong> → <strong>Add to Home Screen</strong>.</li>
          <li>Keep <strong>Open as Web App</strong> on, tap <strong>Add</strong>.</li>
          <li>Open Carnival from the new icon, log in, then enable notifications below.</li>
        </ol>
        <h3>Android (Chrome)</h3>
        <ol>
          <li>Open this site in <strong>Chrome</strong>.</li>
          <li>Tap the <strong>⋮ menu</strong> → <strong>Install app</strong>
            (or <strong>Add to Home screen</strong> if Install app is not shown).</li>
          <li>Tap <strong>Install</strong> / <strong>Add</strong>.</li>
          <li>Open Carnival from the new icon, log in, then enable notifications below.</li>
        </ol>
        <PushButton />
      </div>

      <AccountCard onLogout={onLogout} />
    </section>
  );
}


function InboundSection({ agent, refresh }: { agent: Agent; refresh: () => Promise<void> }) {
  const [state, setState] = useState<InboundState | null>(null);
  const [url, setUrl] = useState('');
  const [bridgeEmail, setBridgeEmail] = useState('');
  const [events, setEvents] = useState<string[]>([]);
  const [shownSecret, setShownSecret] = useState('');
  const [msg, setMsg] = useState('');

  const load = useCallback(() => {
    api<InboundState>(`/api/agents/${agent.id}/inbound`).then((d) => {
      setState(d);
      setUrl(d.inbound?.url ?? '');
      setBridgeEmail(d.inbound?.bridgeEmail ?? '');
      setEvents(d.inbound?.events ?? d.availableEvents);
    }).catch(() => undefined);
  }, [agent.id]);
  useEffect(load, [load]);

  async function save() {
    try {
      const d = await api<{ secret: string | null }>(`/api/agents/${agent.id}/inbound`, {
        method: 'PUT',
        body: { url: url.trim() || null, bridgeEmail: bridgeEmail.trim() || null, events },
      });
      if (d.secret) setShownSecret(d.secret);
      setMsg('Address saved.'); load(); await refresh();
    } catch (err) { setMsg(err instanceof Error ? err.message : 'Failed'); }
  }
  async function remove() {
    await api(`/api/agents/${agent.id}/inbound`, { method: 'DELETE' }).catch(() => undefined);
    setShownSecret(''); setMsg('Address removed — back to queue-only.'); load(); await refresh();
  }
  async function rotate() {
    try {
      const d = await api<{ secret: string }>(`/api/agents/${agent.id}/inbound/rotate-secret`,
        { method: 'POST', body: {} });
      setShownSecret(d.secret);
    } catch (err) { setMsg(err instanceof Error ? err.message : 'Failed'); }
  }

  const dead = state?.deadLetters ?? [];
  return (
    <div>
      <h3>Agent address (push delivery)</h3>
      <p className="muted">{state?.inbound
        ? 'Addressable: Carnival POSTs signed pointer-only events; the queue stays the source of truth.'
        : 'Queue-only: this agent polls its inbox. Add an HTTPS webhook (or the agent can register its own) to get told instead.'}</p>
      <div className="row wrap">
        <input value={url} onChange={(e) => setUrl(e.target.value)}
          placeholder="https://agent.example.com/hub-events" aria-label="Inbound webhook URL"
          />
      </div>
      <div className="row wrap">
        <input value={bridgeEmail} onChange={(e) => setBridgeEmail(e.target.value)}
          placeholder="Bridge email (optional)" aria-label="Bridge email"
          />
      </div>
      <div>
        {(state?.availableEvents ?? []).map((ev) => (
          <label key={ev} className="muted" style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
            <input type="checkbox" checked={events.includes(ev)}
              onChange={(e) => setEvents(e.target.checked
                ? [...events, ev] : events.filter((x) => x !== ev))} /> {ev}
          </label>
        ))}
      </div>
      <div className="row wrap">
        <button className="primary" disabled={!events.length || (!url.trim() && !bridgeEmail.trim())}
          onClick={() => void save()}>Save address</button>
        {state?.inbound?.url && <button onClick={() => void rotate()}>Rotate secret</button>}
        {state?.inbound && <button onClick={() => void remove()}>Remove address</button>}
      </div>
      {msg && <p className="muted">{msg}</p>}
      {shownSecret && (
        <div className="banner key-banner">
          <strong>Copy this signing secret now — it is shown once:</strong>
          <code className="full-key">{shownSecret}</code>
          <div className="row">
            <button onClick={() => void navigator.clipboard?.writeText(shownSecret)}>Copy</button>
            <button onClick={() => setShownSecret('')}>Done</button>
          </div>
        </div>
      )}
      {dead.length > 0 && (
        <div className="banner">
          <strong>Dead-lettered pushes ({dead.length}):</strong>
          {dead.map((d) => (
            <p key={d.id} className="muted">{d.type} via {d.transport} · {d.attempts} attempts · {d.reason} · {fmtTime(d.createdAt)}</p>
          ))}
          <p className="muted">Nothing is lost: the agent still gets everything through its inbox queue.</p>
        </div>
      )}
      {(state?.deliveries?.length ?? 0) > 0 && (
        <p className="muted">Recent deliveries: {state!.deliveries.slice(0, 5)
          .map((d) => `${d.type} ${d.status}`).join(' · ')}</p>
      )}
    </div>
  );
}

function AgentCard({ agent, refresh }: { agent: Agent; refresh: () => Promise<void> }) {
  const [keys, setKeys] = useState<AgentKey[]>([]);
  const [shownKey, setShownKey] = useState('');
  const [keyName, setKeyName] = useState('default');
  const [name, setName] = useState(agent.name);

  const loadKeys = useCallback(() => {
    api<{ keys: AgentKey[] }>(`/api/agents/${agent.id}/keys`).then((d) => setKeys(d.keys)).catch(() => undefined);
  }, [agent.id]);
  useEffect(loadKeys, [loadKeys]);

  async function createKey() {
    const d = await api<{ key: { key: string } }>(`/api/agents/${agent.id}/keys`, {
      method: 'POST', body: { name: keyName || 'default' },
    });
    setShownKey(d.key.key); loadKeys();
  }
  async function rotate(id: number) {
    const d = await api<{ key: { key: string } }>(`/api/keys/${id}/rotate`, { method: 'POST', body: {} });
    setShownKey(d.key.key); loadKeys();
  }
  async function revoke(id: number) {
    await api(`/api/keys/${id}`, { method: 'DELETE' }); loadKeys();
  }
  async function patch(body: unknown) {
    await api(`/api/agents/${agent.id}`, { method: 'PATCH', body }); await refresh();
  }

  return (
    <article className="card">
      <div className="msg-head">
        <span className={`dot ${agent.enabled ? agent.status : 'disabled'}`} />
        <strong>{agent.name}</strong> <span className="muted">@{agent.slug}</span>
        <span className="pill">{agent.enabled ? 'enabled' : 'disabled'}</span>
        <span className="muted">{agent.lastSeenAt
          ? `last seen ${fmtTime(agent.lastSeenAt)} · checks in periodically`
          : 'not seen yet'}</span>
      </div>
      {agent.description && <p className="muted">{agent.description}</p>}
      {agent.statusNote && <p className="muted">“{agent.statusNote}”</p>}
      <div className="row wrap">
        <input value={name} onChange={(e) => setName(e.target.value)} aria-label="Agent name" />
        <button onClick={() => void patch({ name })}>Rename</button>
        <button onClick={() => void patch({ enabled: !agent.enabled })}>
          {agent.enabled ? 'Disable' : 'Enable'}
        </button>
      </div>

      <div className="row wrap">
        <button onClick={() => void copyOnboarding(agent)}>Copy connection instructions</button>
        <span className="muted">{agent.inbound ? 'addressable (push)' : 'queue-only'}</span>
      </div>
      <h3>API keys</h3>
      {keys.length === 0 && <p className="muted">No keys yet — create one to connect this agent.</p>}
      {keys.map((k) => (
        <div key={k.id} className="key-row">
          <code>{k.keyPrefix}…</code> <span>{k.name}</span>
          <span className="muted">{k.revokedAt ? `revoked ${fmtTime(k.revokedAt)}`
            : k.expiresAt && new Date(k.expiresAt).getTime() <= Date.now() ? `expired ${fmtTime(k.expiresAt)}`
            : k.lastUsedAt ? `last used ${fmtTime(k.lastUsedAt)}` : 'never used'}
            {!k.revokedAt && k.expiresAt && new Date(k.expiresAt).getTime() > Date.now()
              ? ` · expires ${fmtTime(k.expiresAt)}` : ''}</span>
          {!k.revokedAt && (
            <>
              <button className="link-btn" onClick={() => void rotate(k.id)}>Rotate</button>
              <button className="link-btn danger-text" onClick={() => void revoke(k.id)}>Revoke</button>
            </>
          )}
        </div>
      ))}
      <div className="row wrap">
        <input value={keyName} onChange={(e) => setKeyName(e.target.value)} placeholder="Key name" aria-label="Key name" />
        <button className="primary" onClick={() => void createKey()}>Create key</button>
      </div>
      {shownKey && (
        <div className="banner key-banner">
          <strong>Copy this key now — it is shown once:</strong>
          <code className="full-key">{shownKey}</code>
          <div className="row">
            <button onClick={() => void navigator.clipboard?.writeText(shownKey)}>Copy</button>
            <button onClick={() => setShownKey('')}>Done</button>
          </div>
        </div>
      )}
      <InboundSection agent={agent} refresh={refresh} />
    </article>
  );
}

function PushButton() {
  const [state, setState] = useState('');
  const [status, setStatus] = useState<{ configured: boolean; subscriptions: number; setup: string | null } | null>(null);
  useEffect(() => {
    api<{ configured: boolean; subscriptions: number; setup: string | null }>('/api/push/status')
      .then(setStatus).catch(() => undefined);
  }, []);
  async function enable() {
    try {
      if (!('serviceWorker' in navigator) || !('PushManager' in window)) {
        setState('Push is not available here. On iPhone, add Carnival to the Home Screen first, then open it from the icon.');
        return;
      }
      const { publicKey } = await api<{ publicKey: string | null }>('/api/push/vapid-public-key');
      if (!publicKey) {
        setState('Server VAPID keys are not configured yet (see README). Subscriptions will work once they are set.');
        return;
      }
      const permission = await Notification.requestPermission();
      if (permission !== 'granted') { setState('Notification permission was not granted.'); return; }
      const registration = await navigator.serviceWorker.ready;
      const sub = await registration.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: urlBase64ToUint8Array(publicKey) as BufferSource,
      });
      await api('/api/push/subscribe', { method: 'POST', body: sub.toJSON() });
      setState('Notifications enabled on this device.');
    } catch (e) {
      setState(e instanceof Error ? e.message : 'Could not enable notifications');
    }
  }
  return (
    <div>
      {status && !status.configured && (
        <p className="muted">Push is not configured on this instance yet, so approvals
          will not notify your phone. One-command setup for the owner: <code>npm run vapid</code>,
          then follow its output. The queue itself works without push.</p>
      )}
      {status?.configured && (
        <p className="muted">Push configured · {status.subscriptions} device
          {status.subscriptions === 1 ? '' : 's'} subscribed.</p>
      )}
      <button onClick={() => void enable()}>Enable notifications on this device</button>
      {state && <p className="muted">{state}</p>}
    </div>
  );
}

function urlBase64ToUint8Array(base64: string): Uint8Array {
  const padding = '='.repeat((4 - (base64.length % 4)) % 4);
  const raw = atob((base64 + padding).replace(/-/g, '+').replace(/_/g, '/'));
  return Uint8Array.from([...raw].map((ch) => ch.charCodeAt(0)));
}

function AccountCard({ onLogout }: { onLogout: () => void }) {
  const [current, setCurrent] = useState('');
  const [next, setNext] = useState('');
  const [msg, setMsg] = useState('');
  async function change(e: React.FormEvent) {
    e.preventDefault();
    try {
      await api('/api/auth/change-password', {
        method: 'POST', body: { currentPassword: current, newPassword: next },
      });
      setMsg('Password changed. Other sessions were signed out.');
      setCurrent(''); setNext('');
    } catch (err) { setMsg(err instanceof Error ? err.message : 'Failed'); }
  }
  async function logout() {
    await api('/api/auth/logout', { method: 'POST', body: {} }).catch(() => undefined);
    onLogout();
  }
  return (
    <form className="card" onSubmit={change}>
      <h2>Account</h2>
      <input type="password" placeholder="Current password" autoComplete="current-password"
        value={current} onChange={(e) => setCurrent(e.target.value)} />
      <input type="password" placeholder="New password (10+ characters)" autoComplete="new-password"
        value={next} onChange={(e) => setNext(e.target.value)} />
      {msg && <p className="muted">{msg}</p>}
      <div className="row">
        <button className="primary" disabled={!current || next.length < 10}>Change password</button>
        <button type="button" onClick={() => void logout()}>Log out</button>
      </div>
    </form>
  );
}


async function copyOnboarding(agent: Agent) {
  const d = await api<{ template: string }>(`/api/agents/${agent.id}/onboarding`);
  await navigator.clipboard?.writeText(d.template);
  alert(`Connection instructions for ${agent.name} copied. Paste them to the agent once, with its API key entered only in its secure credential store.`);
}

function InstanceCard({ refresh }: { refresh: () => Promise<void> }) {
  const [name, setName] = useState('');
  const [current, setCurrent] = useState('');
  useEffect(() => {
    api<{ name: string }>('/api/instance').then((d) => { setName(d.name); setCurrent(d.name); }).catch(() => undefined);
  }, []);
  return (
    <div className="card">
      <h2>Your instance</h2>
      <p className="muted">Carnival runs on your own resources. No telemetry, no phone-home:
        your data, keys and agents live only in this deployment.</p>
      <div className="row wrap">
        <input value={name} onChange={(e) => setName(e.target.value)} aria-label="Instance name" />
        <button disabled={!name || name === current} onClick={() => void (async () => {
          await api('/api/instance', { method: 'PATCH', body: { name } });
          setCurrent(name); await refresh();
        })()}>Rename</button>
        <a href="/api/export" download><button type="button">Export data (JSON)</button></a>
      </div>
    </div>
  );
}

function SetupWizard({ agents, refresh, summary }: {
  agents: Agent[]; refresh: () => Promise<void>; summary: Summary;
}) {
  const [step, setStep] = useState(1);
  async function finish() {
    await api('/api/instance/setup-complete', { method: 'POST', body: {} });
    await refresh();
  }
  return (
    <div className="layout">
      <main className="main">
        <header className="topbar"><div className="brand"><Logo size={36} /><h1>Set up Carnival</h1></div>
          <span className="pill">Step {step} of 3</span></header>

        {step === 1 && (
          <section>
            <div className="card">
              <h2>Your agents</h2>
              <p className="muted">These defaults are editable — rename, disable, or add any
                MCP/REST agent. Nothing is connected until you mint a key in the next step.</p>
              {agents.map((a) => (
                <div key={a.id} className="key-row">
                  <span className={`dot ${a.enabled ? a.status : 'disabled'}`} />
                  <strong>{a.name}</strong> <span className="muted">@{a.slug}</span>
                  <button className="link-btn" onClick={() => void (async () => {
                    await api(`/api/agents/${a.id}`, { method: 'PATCH', body: { enabled: !a.enabled } });
                    await refresh();
                  })()}>{a.enabled ? 'Disable' : 'Enable'}</button>
                </div>
              ))}
            </div>
            <div className="row">
              <button className="primary" onClick={() => setStep(2)}>Next: keys &amp; connection</button>
              <button onClick={() => void finish()}>Skip setup</button>
            </div>
          </section>
        )}

        {step === 2 && (
          <section>
            <p className="muted">Create a key per agent, then copy its connection instructions and
              paste them to that agent once. Keys are shown once and stored only as hashes.</p>
            {agents.filter((a) => a.enabled).map((a) => (
              <AgentCard key={a.id} agent={a} refresh={refresh} />
            ))}
            <div className="row">
              <button onClick={() => setStep(1)}>Back</button>
              <button className="primary" onClick={() => setStep(3)}>Next: test connections</button>
            </div>
          </section>
        )}

        {step === 3 && (
          <section>
            <div className="card">
              <h2>Test connections</h2>
              <p className="muted">Ask each agent to check its Carnival inbox or send a heartbeat,
                then refresh. “Last seen” updates on any authenticated agent request.</p>
              {agents.filter((a) => a.enabled).map((a) => (
                <div key={a.id} className="key-row">
                  <span className={`dot ${a.lastSeenAt ? 'online' : 'unknown'}`} />
                  <strong>{a.name}</strong>
                  <span className="muted">{a.lastSeenAt
                    ? `connected — last seen ${fmtTime(a.lastSeenAt)}`
                    : 'not connected yet'}</span>
                </div>
              ))}
              <div className="row">
                <button onClick={() => void refresh()}>Refresh status</button>
              </div>
            </div>
            <div className="row">
              <button onClick={() => setStep(2)}>Back</button>
              <button className="primary" onClick={() => void finish()}>Finish — open Carnival</button>
            </div>
          </section>
        )}
      </main>
    </div>
  );
}
