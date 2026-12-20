export interface Agent {
  id: number; slug: string; name: string; aliases: string[]; description: string;
  enabled: boolean; status: string; statusNote: string; lastHeartbeatAt: string | null; lastSeenAt: string | null;
  inbound?: {
    url: string | null; events: string[]; maxBodyBytes: number; bridgeEmail: string | null;
  } | null;
  deadLetters?: number;
}
export interface InboundState {
  inbound: {
    url: string | null; events: string[]; maxBodyBytes: number;
    bridgeEmail: string | null; hasSecret: boolean;
  } | null;
  deliveries: Array<{
    id: string; transport: string; type: string; status: string; attempts: number;
    lastError: string; createdAt: string; deliveredAt: string | null;
  }>;
  deadLetters: Array<{
    id: string; transport: string; type: string; attempts: number; reason: string; createdAt: string;
  }>;
  availableEvents: string[];
}
export interface DeliveryState {
  agentId: number; slug: string; name: string;
  state: 'acked' | 'read' | 'pushed' | 'queued';
  lastSeenAt: string | null; note: string;
}
export interface Message {
  id: number; body: string; parentId: number | null; taskId: number | null; createdAt: string;
  author: { type: string; agentId?: number; slug?: string; name?: string };
  mentions: string[]; provenance: string; readBy?: string[]; ackedBy?: string[];
  delivery?: DeliveryState[];
}
export interface Task {
  id: number; title: string; description: string; acceptanceCriteria: string;
  status: string; priority: string; assigneeAgentId: number | null; assigneeSlug: string | null;
  claimedByAgentId: number | null; leaseExpiresAt: string | null; result: string;
  completionReport?: {
    summary?: string; outcome?: string; artifactIds?: number[]; followUps?: string[];
    completedBy?: { type: string; slug?: string }; completedAt?: string;
  };
  agentTurnCount: number; maxAgentTurns: number; createdAt: string; updatedAt: string;
  creator: { type: string; agentId?: number }; provenance: string;
  parentTaskId: number | null; contextPack: any;
}
export interface ApprovalAction {
  type?: string; target?: string; amount?: number; currency?: string;
  reversibility?: string; link?: string; summary?: string;
}
export interface Approval {
  id: number; taskId: number | null; requestedBySlug: string | null;
  requestedByName?: string | null; title: string;
  detail: string; risk?: string; expiresAt?: string | null; expiredAt?: string | null;
  action?: ApprovalAction;
  status: string; ownerNote: string; createdAt: string; decidedAt: string | null;
  autoApproved?: boolean; policyId?: number | null; undoUntil?: string | null;
  deduped?: boolean; idempotent?: boolean;
  provenance?: string;
}
export interface ApprovalPolicy {
  id: number; agentId: number | null; agentSlug: string | null; agentName: string | null;
  actionType: string | null; maxRisk: string; enabled: boolean; note: string;
  createdAt: string; expiresAt: string | null; revokedAt: string | null;
}
export interface Digest {
  windowHours: number; approvalsRequested: number; decisionsMade: number;
  autoApproved: number; approvalsExpired: number; tasksCompleted: number;
  openTasks: number; longestWaitingSince: string | null;
}
export interface DeadLetter {
  id: string; agentId: number; agentSlug: string; agentName: string;
  transport: string; type: string; attempts: number; reason: string; createdAt: string;
}
export interface HomeData {
  approvals: Approval[]; approvalsNextCursor?: number | null;
  blockedTasks: Task[]; deadLetters: DeadLetter[];
  counts: { pendingApprovals: number; blockedTasks: number; deadLetters: number; pendingEnrollments: number };
  digest?: Digest; policies?: ApprovalPolicy[];
  agents: Agent[]; instance: InstanceInfo; generatedAt?: string;
}
export interface AuditEntry {
  id: number; actorType: string; actorAgentId: number | null;
  actorSlug: string | null; actorName: string | null;
  action: string; entity: string; entityId: number | null; detail: string;
  scope: string; provenance: string; createdAt: string;
}
export interface Artifact {
  id: number; taskId: number | null; title: string; kind: string; content: string;
  url: string; creator: { type: string; agentId?: number; slug?: string | null }; createdAt: string;
  messageId?: number | null; provenance?: string;
}
export interface InstanceInfo { name: string; setupCompleted: boolean; version: string }
export interface Summary {
  unreadMessages: number; pendingApprovals: number; openTasks: number;
  blockedTasks?: number; deadLetters?: number;
  pendingEnrollments?: number;
  agents: Agent[]; instance: InstanceInfo;
}
export interface Enrollment {
  id: number; userCode: string; agentName: string; clientInfo: string;
  requestedScopes: string[]; ip: string; createdAt: string; expiresAt: string;
}

export class ApiError extends Error {
  constructor(public status: number, message: string, public code = '', public details?: any) {
    super(message);
  }
}

export async function api<T>(path: string, options: { method?: string; body?: unknown } = {}): Promise<T> {
  let res: Response;
  try {
    res = await fetch(path, {
      method: options.method ?? 'GET',
      headers: { 'content-type': 'application/json', 'x-requested-with': 'agent-hub' },
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
      credentials: 'same-origin',
    });
  } catch {
    throw new ApiError(0, 'Network unavailable');
  }
  const data: any = await res.json().catch(() => ({}));
  if (!res.ok) throw new ApiError(res.status, data?.error?.message ?? `Request failed (${res.status})`, data?.error?.code ?? '', data?.error?.details);
  return data as T;
}

// ---- Offline queue for owner writes (messages + tasks) ----
export interface QueuedWrite { id: string; path: string; body: unknown; label: string; queuedAt: string }
const QUEUE_KEY = 'agent-hub-offline-queue';

export function loadQueue(): QueuedWrite[] {
  try { return JSON.parse(localStorage.getItem(QUEUE_KEY) ?? '[]'); } catch { return []; }
}
export function saveQueue(queue: QueuedWrite[]) {
  localStorage.setItem(QUEUE_KEY, JSON.stringify(queue));
}
export function enqueue(path: string, body: unknown, label: string): QueuedWrite[] {
  const queue = [...loadQueue(), {
    id: `${Date.now()}-${Math.random().toString(36).slice(2)}`, path, body, label,
    queuedAt: new Date().toISOString(),
  }];
  saveQueue(queue);
  return queue;
}


// ---- ETag revalidation for live polling (304 = nothing changed) ----
const etags = new Map<string, string>();
export async function apiEtag<T>(path: string): Promise<T | null> {
  let res: Response;
  try {
    res = await fetch(path, {
      headers: {
        'content-type': 'application/json', 'x-requested-with': 'agent-hub',
        ...(etags.get(path) ? { 'if-none-match': etags.get(path)! } : {}),
      },
      credentials: 'same-origin',
    });
  } catch { throw new ApiError(0, 'Network unavailable'); }
  if (res.status === 304) return null;
  const etag = res.headers.get('etag');
  if (etag) etags.set(path, etag);
  const data: any = await res.json().catch(() => ({}));
  if (!res.ok) throw new ApiError(res.status, data?.error?.message ?? `Request failed (${res.status})`, data?.error?.code ?? '');
  return data as T;
}

// ---- Cached home for instant perceived load (stale-while-revalidate) ----
const HOME_CACHE_KEY = 'carnival-home-cache-v1';
export function loadHomeCache(): { home: HomeData; summary: Summary; savedAt: number } | null {
  try {
    const raw = localStorage.getItem(HOME_CACHE_KEY);
    return raw ? JSON.parse(raw) : null;
  } catch { return null; }
}
export function saveHomeCache(home: HomeData, summary: Summary) {
  try {
    localStorage.setItem(HOME_CACHE_KEY, JSON.stringify({ home, summary, savedAt: Date.now() }));
  } catch { /* cache is best-effort */ }
}
