/**
 * Durable task and A2A control-plane helpers.
 * The host stores the returned values in the dshbot settings catalog.
 */

export const TASK_STATUS = Object.freeze({
  QUEUED: 'queued',
  DELIVERED: 'delivered',
  COMPLETED: 'completed',
  FAILED: 'failed',
  EXPIRED: 'expired',
});

const TERMINAL_STATUSES = new Set([
  TASK_STATUS.COMPLETED,
  TASK_STATUS.FAILED,
  TASK_STATUS.EXPIRED,
]);
const MAX_TASK_TEXT = 8_000;
const MAX_CONSTRAINTS = 12;
const MAX_A2A_AUDIT = 200;

function cleanText(value, max = MAX_TASK_TEXT) {
  const text = String(value ?? '').trim();
  return text.length <= max ? text : text.slice(0, max);
}

export function normalizeTaskConstraints(value) {
  if (!Array.isArray(value)) return [];
  return value
    .map((entry) => cleanText(entry, 500))
    .filter(Boolean)
    .slice(0, MAX_CONSTRAINTS);
}

export function newTaskId(prefix = 'dshbot-task') {
  return globalThis.crypto?.randomUUID?.() ?? `${prefix}-${Date.now().toString(36)}`;
}

export function isTerminalTaskStatus(status) {
  return TERMINAL_STATUSES.has(String(status ?? ''));
}

export function findTask(tasks, taskId) {
  const id = String(taskId ?? '').trim();
  if (!id) return undefined;
  return (Array.isArray(tasks) ? tasks : []).find((task) => task.id === id);
}

function event(type, actorId, detail, at) {
  return {
    type: String(type),
    actorId: String(actorId ?? ''),
    detail: cleanText(detail, 500),
    at,
  };
}

function withEvent(task, type, actorId, detail, at) {
  return {
    ...task,
    events: [...(Array.isArray(task.events) ? task.events : []), event(type, actorId, detail, at)],
    updatedAt: at,
  };
}

export function createTask(tasks, input, at = Date.now()) {
  const list = Array.isArray(tasks) ? tasks : [];
  const fromId = String(input?.fromId ?? '').trim();
  const toId = String(input?.toId ?? '').trim();
  const idempotencyKey = cleanText(input?.idempotencyKey, 200);
  if (idempotencyKey) {
    const existing = list.find((task) => (
      task.fromId === fromId
      && task.toId === toId
      && task.idempotencyKey === idempotencyKey
    ));
    if (existing) return { task: existing, tasks: list, created: false };
  }
  const task = withEvent({
    id: cleanText(input?.id, 200) || newTaskId(),
    fromId,
    fromName: cleanText(input?.fromName, 200),
    toId,
    toName: cleanText(input?.toName, 200),
    task: cleanText(input?.task),
    constraints: normalizeTaskConstraints(input?.constraints),
    successCriteria: cleanText(input?.successCriteria, 2_000),
    idempotencyKey,
    status: TASK_STATUS.QUEUED,
    attempts: 0,
    resultSummary: '',
    error: '',
    createdAt: at,
    updatedAt: at,
    events: [],
  }, 'created', fromId, 'Task created', at);
  return { task, tasks: [...list, task], created: true };
}

export function markTaskDelivered(tasks, taskId, actorId, at = Date.now()) {
  const current = findTask(tasks, taskId);
  if (!current) return { ok: false, tasks: Array.isArray(tasks) ? tasks : [], error: 'Task not found.' };
  if (isTerminalTaskStatus(current.status) || current.status === TASK_STATUS.DELIVERED) {
    return { ok: true, task: current, tasks: Array.isArray(tasks) ? tasks : [] };
  }
  const next = withEvent({
    ...current,
    status: TASK_STATUS.DELIVERED,
    attempts: Number(current.attempts) + 1,
  }, 'delivered', actorId, 'Task reached the recipient.', at);
  return {
    ok: true,
    task: next,
    tasks: tasks.map((entry) => entry.id === next.id ? next : entry),
  };
}

export function finishTask(tasks, taskId, status, actorId, patch = {}, at = Date.now()) {
  const current = findTask(tasks, taskId);
  if (!current) return { ok: false, tasks: Array.isArray(tasks) ? tasks : [], error: 'Task not found.' };
  const nextStatus = String(status ?? '');
  if (![TASK_STATUS.COMPLETED, TASK_STATUS.FAILED].includes(nextStatus)) {
    return { ok: false, tasks, error: 'Task status must be completed or failed.' };
  }
  if (isTerminalTaskStatus(current.status)) {
    return { ok: true, task: current, tasks };
  }
  let working = current;
  if (working.status === TASK_STATUS.QUEUED) {
    working = withEvent({
      ...working,
      status: TASK_STATUS.DELIVERED,
      attempts: Number(working.attempts) + 1,
    }, 'delivered', actorId, 'Task was completed after queued delivery.', at);
  }
  const resultSummary = cleanText(patch.resultSummary, 4_000);
  const error = cleanText(patch.error, 2_000);
  const next = withEvent({
    ...working,
    status: nextStatus,
    resultSummary: nextStatus === TASK_STATUS.COMPLETED ? resultSummary : '',
    error: nextStatus === TASK_STATUS.FAILED ? error : '',
  }, nextStatus, actorId, nextStatus === TASK_STATUS.COMPLETED ? resultSummary : error, at);
  return {
    ok: true,
    task: next,
    tasks: tasks.map((entry) => entry.id === next.id ? next : entry),
  };
}

/**
 * A direct delegation is allowed when the target explicitly grants the sender,
 * or when both bots share a group room. Empty allowlists preserve ordinary
 * message compatibility but do not grant arbitrary task delegation.
 */
export function canDelegateToAgent(items, fromBotId, toBotId) {
  const list = Array.isArray(items) ? items : [];
  const target = list.find((entry) => entry.id === toBotId && entry.kind !== 'room');
  if (!target) return false;
  const allowed = Array.isArray(target.allowedSenderIds) ? target.allowedSenderIds : [];
  if (allowed.length > 0) return allowed.includes(fromBotId);
  return list.some((entry) => (
    entry.kind === 'room'
    && Array.isArray(entry.memberBotIds)
    && entry.memberBotIds.includes(fromBotId)
    && entry.memberBotIds.includes(toBotId)
  ));
}

export function appendA2AAudit(audit, input, at = Date.now()) {
  const row = {
    id: newTaskId('dshbot-a2a'),
    type: cleanText(input?.type, 100),
    taskId: cleanText(input?.taskId, 200),
    fromId: cleanText(input?.fromId, 200),
    toId: cleanText(input?.toId, 200),
    detail: cleanText(input?.detail, 1_000),
    at,
  };
  return [...(Array.isArray(audit) ? audit : []), row].slice(-MAX_A2A_AUDIT);
}

export function tasksForBot(tasks, botId, options = {}) {
  const id = String(botId ?? '');
  let rows = (Array.isArray(tasks) ? tasks : []).filter((task) => (
    task.fromId === id || task.toId === id
  ));
  if (options.taskId) rows = rows.filter((task) => task.id === options.taskId);
  if (options.status) rows = rows.filter((task) => task.status === options.status);
  return rows.slice(-Math.max(1, Math.min(50, Number(options.limit) || 20)));
}

export function taskStatusDetail(task) {
  if (!task) return 'Task not found.';
  const result = task.status === TASK_STATUS.COMPLETED
    ? task.resultSummary
    : task.status === TASK_STATUS.FAILED ? task.error : '';
  return `[${task.status}] ${task.id}${result ? ` — ${result}` : ''}`;
}
