/**
 * Host tools for structured A2A tasks.
 * Tasks remain native dshbot catalog data so the standalone plugin has no
 * database or worker dependency.
 */
import { defineTool } from '@deepseek-ai/dsh-tools';
import {
  buildAgentInboundWakePrompt,
  clampAgentMessage,
  enqueueAgentInbound,
  resolveSendToAgentTarget,
} from './agent-messaging.js';
import { ackInboxMessages } from './inbox-drain.js';
import { upsertItem } from './catalog.js';
import {
  TASK_STATUS,
  appendA2AAudit,
  canDelegateToAgent,
  createTask,
  finishTask,
  findTask,
  markTaskDelivered,
  tasksForBot,
  taskStatusDetail,
} from './tasks.js';

function readCatalog(scope) {
  return scope.get() ?? { items: [], tasks: [], audit: [] };
}

function senderFor(items, sessionId) {
  return items.find((entry) => (
    entry.sessionId === sessionId && entry.kind !== 'room'
  ));
}

function refusal(scope, catalog, fromId, toId, detail, type = 'task.refused') {
  scope.set({
    ...catalog,
    audit: appendA2AAudit(catalog.audit, {
      type,
      fromId,
      toId,
      detail,
    }),
  });
  return { ok: false, taskId: '', status: 'refused', detail };
}

async function wakeAgent(ctx, scope, target, inbound) {
  try {
    const live = ctx.sessions?.get?.(target.sessionId);
    const agent = live?.agent ?? live;
    if (!agent || typeof agent.followup !== 'function') return false;
    await agent.followup({
      content: [{ type: 'text', text: buildAgentInboundWakePrompt(inbound) }],
      source: { kind: 'user' },
    });
    ackInboxMessages(scope, target.id, [inbound]);
    return true;
  } catch {
    return false;
  }
}

function taskUpdateMessage(task, actorId, actorName, at) {
  const completed = task.status === TASK_STATUS.COMPLETED;
  const detail = completed
    ? task.resultSummary || 'completed without a summary'
    : task.error || 'failed without a reason';
  return {
    kind: 'task-update',
    taskId: task.id,
    fromId: actorId,
    fromName: actorName,
    text: `[Task update] ${task.id} is ${task.status}: ${detail}`,
    timestampMs: at,
  };
}

function taskLine(task) {
  const route = `${task.fromName || task.fromId} -> ${task.toName || task.toId}`;
  return `${taskStatusDetail(task)} (${route})${task.attempts ? ` attempts=${task.attempts}` : ''}`;
}

/**
 * @param {import('@deepseek-ai/cordis').Context} ctx
 * @param {{ getScope: () => { get: () => any, set: (v: any) => void } }} deps
 */
export function registerTaskTools(ctx, deps) {
  const getScope = deps.getScope;

  ctx.tools.register(defineTool({
    name: 'delegate_to_agent',
    description: 'Create an asynchronous task for a permitted peer bot with explicit constraints and success criteria.',
    timeoutMs: 30_000,
    parameters: {
      botId: {
        type: 'string',
        required: true,
        description: 'Catalog id of the peer bot. Direct task delegation is limited to shared-room peers or explicit allowlists.',
      },
      task: {
        type: 'string',
        required: true,
        description: 'The concrete task to perform.',
      },
      constraints: {
        type: 'array',
        items: { type: 'string' },
        description: 'Rules or boundaries the recipient must follow.',
      },
      successCriteria: {
        type: 'string',
        description: 'What a satisfactory result must contain.',
      },
      idempotencyKey: {
        type: 'string',
        description: 'Stable caller-chosen key. Reusing it returns the existing task instead of creating a duplicate.',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean', required: true },
          taskId: { type: 'string', required: true },
          status: { type: 'string', required: true },
          detail: { type: 'string', required: true },
        },
      },
      render: (_args, value) => [{ type: 'text', text: value.detail }],
    },
    presentCall: (args) => ({
      card: 'generic',
      title: 'Delegate task',
      kind: 'other',
      content: [{ type: 'text', text: String(args.task ?? '') }],
    }),
    presentResult: (_args, result) => ({
      card: 'generic',
      title: result.ok ? 'Task delegated' : 'Task refused',
      content: [{ type: 'text', text: String(result.value?.detail ?? '') }],
    }),
    async execute(args, exec) {
      const parent = exec.agent;
      if (!parent?.session?.id) throw new Error('delegate_to_agent requires a calling agent session');
      const scope = getScope();
      const catalog = readCatalog(scope);
      const sender = senderFor(catalog.items ?? [], parent.session.id);
      if (!sender) throw new Error('delegate_to_agent is only available from a 1:1 bot session');

      const taskText = clampAgentMessage(args.task);
      if (!taskText) return refusal(scope, catalog, sender.id, String(args.botId ?? ''), 'Task was empty; nothing was delegated.');
      const resolved = resolveSendToAgentTarget(catalog.items ?? [], sender.id, String(args.botId ?? ''));
      if (!resolved.ok) return refusal(scope, catalog, sender.id, String(args.botId ?? ''), resolved.error);
      if (resolved.toGroup) {
        return refusal(scope, catalog, sender.id, resolved.to.id, 'Tasks target individual bots only; use send_to_agent to post into a group room.');
      }
      if (!canDelegateToAgent(catalog.items ?? [], sender.id, resolved.to.id)) {
        return refusal(
          scope,
          catalog,
          sender.id,
          resolved.to.id,
          `Task delegation to ${String(resolved.to.name ?? '') || resolved.to.id} is not permitted. Share a group room or add the sender to the target allowlist.`,
        );
      }

      const at = Date.now();
      const created = createTask(catalog.tasks, {
        fromId: sender.id,
        fromName: sender.name,
        toId: resolved.to.id,
        toName: resolved.to.name,
        task: taskText,
        constraints: args.constraints,
        successCriteria: args.successCriteria,
        idempotencyKey: args.idempotencyKey,
      }, at);
      if (!created.created) {
        return {
          ok: true,
          taskId: created.task.id,
          status: created.task.status,
          detail: `Task already exists: ${taskStatusDetail(created.task)}.`,
        };
      }

      const inbound = {
        kind: 'task',
        taskId: created.task.id,
        task: created.task.task,
        constraints: created.task.constraints,
        successCriteria: created.task.successCriteria,
        fromId: sender.id,
        fromName: sender.name,
        text: created.task.task,
        timestampMs: at,
      };
      const target = {
        ...resolved.to,
        inbox: enqueueAgentInbound(resolved.to.inbox, inbound),
        updatedAt: at,
      };
      scope.set({
        ...catalog,
        items: upsertItem(catalog.items ?? [], target),
        tasks: created.tasks,
        audit: appendA2AAudit(catalog.audit, {
          type: 'task.created',
          taskId: created.task.id,
          fromId: sender.id,
          toId: resolved.to.id,
          detail: 'Task queued.',
        }, at),
      });

      const woke = await wakeAgent(ctx, scope, target, inbound);
      if (woke) {
        const latest = readCatalog(scope);
        const delivered = markTaskDelivered(latest.tasks, created.task.id, resolved.to.id);
        if (delivered.ok) {
          scope.set({
            ...latest,
            tasks: delivered.tasks,
            audit: appendA2AAudit(latest.audit, {
              type: 'task.delivered',
              taskId: created.task.id,
              fromId: sender.id,
              toId: resolved.to.id,
              detail: 'Recipient wake accepted.',
            }),
          });
        }
      }
      const latestTask = findTask(readCatalog(scope).tasks, created.task.id) ?? created.task;
      return {
        ok: true,
        taskId: latestTask.id,
        status: latestTask.status,
        detail: woke
          ? `Delegated ${latestTask.id} to ${resolved.to.name}; the recipient was woken asynchronously.`
          : `Queued ${latestTask.id} for ${resolved.to.name}; it will run when that bot's chat wakes.`,
      };
    },
  }));

  ctx.tools.register(defineTool({
    name: 'update_task',
    description: 'Report the completed or failed result of a delegated task addressed to this bot.',
    timeoutMs: 30_000,
    parameters: {
      taskId: { type: 'string', required: true, description: 'The delegated task id from the task prompt.' },
      status: { type: 'string', required: true, description: 'Use completed or failed.' },
      summary: { type: 'string', description: 'Concise result summary when completed.' },
      error: { type: 'string', description: 'Concise failure reason when failed.' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean', required: true },
          taskId: { type: 'string', required: true },
          status: { type: 'string', required: true },
          detail: { type: 'string', required: true },
        },
      },
      render: (_args, value) => [{ type: 'text', text: value.detail }],
    },
    async execute(args, exec) {
      const parent = exec.agent;
      if (!parent?.session?.id) throw new Error('update_task requires a calling agent session');
      const scope = getScope();
      const catalog = readCatalog(scope);
      const sender = senderFor(catalog.items ?? [], parent.session.id);
      if (!sender) throw new Error('update_task is only available from a 1:1 bot session');
      const task = findTask(catalog.tasks, args.taskId);
      if (!task) return refusal(scope, catalog, sender.id, '', 'Task not found.', 'task.update_refused');
      if (task.toId !== sender.id) {
        return refusal(scope, catalog, sender.id, task.fromId, 'Only the assigned recipient can update this task.', 'task.update_refused');
      }
      if (![TASK_STATUS.COMPLETED, TASK_STATUS.FAILED].includes(String(args.status ?? ''))) {
        return refusal(scope, catalog, sender.id, task.fromId, 'Task status must be completed or failed.', 'task.update_refused');
      }
      if (task.status === TASK_STATUS.COMPLETED || task.status === TASK_STATUS.FAILED || task.status === TASK_STATUS.EXPIRED) {
        return { ok: true, taskId: task.id, status: task.status, detail: `Task already ended: ${taskStatusDetail(task)}.` };
      }

      const status = String(args.status);
      const at = Date.now();
      const finished = finishTask(catalog.tasks, task.id, status, sender.id, {
        resultSummary: args.summary,
        error: args.error,
      }, at);
      if (!finished.ok) return refusal(scope, catalog, sender.id, task.fromId, finished.error, 'task.update_refused');
      const update = taskUpdateMessage(finished.task, sender.id, sender.name, at);
      const source = (catalog.items ?? []).find((entry) => entry.id === task.fromId && entry.kind !== 'room');
      const nextItems = source
        ? upsertItem(catalog.items ?? [], {
          ...source,
          inbox: enqueueAgentInbound(source.inbox, update),
          updatedAt: at,
        })
        : catalog.items ?? [];
      scope.set({
        ...catalog,
        items: nextItems,
        tasks: finished.tasks,
        audit: appendA2AAudit(catalog.audit, {
          type: `task.${status}`,
          taskId: task.id,
          fromId: task.fromId,
          toId: sender.id,
          detail: taskStatusDetail(finished.task),
        }, at),
      });

      let woke = false;
      if (source) woke = await wakeAgent(ctx, scope, source, update);
      return {
        ok: true,
        taskId: finished.task.id,
        status: finished.task.status,
        detail: woke
          ? `${taskStatusDetail(finished.task)}. The requester was notified asynchronously.`
          : `${taskStatusDetail(finished.task)}. The requester will see the update when their chat wakes.`,
      };
    },
  }));

  ctx.tools.register(defineTool({
    name: 'list_tasks',
    description: 'List delegated tasks sent by or assigned to this bot, optionally filtered by id or status.',
    timeoutMs: 10_000,
    parameters: {
      taskId: { type: 'string', description: 'Return one task when provided.' },
      status: { type: 'string', description: 'Filter by queued, delivered, completed, failed, or expired.' },
      limit: { type: 'number', description: 'Maximum number of rows, capped at 50.' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean', required: true },
          tasks: { type: 'array', items: { type: 'string' }, required: true },
          detail: { type: 'string', required: true },
        },
      },
      render: (_args, value) => [{ type: 'text', text: value.detail }],
    },
    async execute(args, exec) {
      const parent = exec.agent;
      if (!parent?.session?.id) throw new Error('list_tasks requires a calling agent session');
      const scope = getScope();
      const catalog = readCatalog(scope);
      const sender = senderFor(catalog.items ?? [], parent.session.id);
      if (!sender) throw new Error('list_tasks is only available from a 1:1 bot session');
      const rows = tasksForBot(catalog.tasks, sender.id, {
        taskId: args.taskId,
        status: args.status,
        limit: args.limit,
      });
      const tasks = rows.map(taskLine);
      return {
        ok: true,
        tasks,
        detail: tasks.length > 0 ? tasks.join('\n') : 'No matching delegated tasks.',
      };
    },
  }));
}
