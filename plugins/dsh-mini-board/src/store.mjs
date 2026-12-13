import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { safeUrl } from './ui.mjs';

export const VALID_STATUSES = ['todo', 'doing', 'done'];

function normalizeBotList(input) {
  if (!Array.isArray(input)) {
    if (typeof input === 'string' && input.trim()) {
      return [input.trim()];
    }
    return [];
  }
  const seen = new Set();
  const out = [];
  for (const item of input) {
    const val = String(item || '').trim();
    if (val && !seen.has(val)) {
      seen.add(val);
      out.push(val);
    }
  }
  return out;
}

export function normalizeRoles(roles = {}) {
  return {
    owner: normalizeBotList(roles.owner),
    rd: normalizeBotList(roles.rd),
    qa: normalizeBotList(roles.qa),
  };
}

export function collectUniqueMembers(task) {
  const roles = normalizeRoles(task.roles || {});
  const all = [...roles.owner, ...roles.rd, ...roles.qa];
  if (task.assignee) all.push(task.assignee);
  return normalizeBotList(all);
}

const GROUP_TEXT_FIELDS = ['id', 'name', 'goal', 'status', 'note', 'requestId', 'createdAt', 'sentAt'];

function normalizeGroupId(value) {
  if (value === null) return null;
  if (typeof value !== 'string' || !value.trim()) {
    throw new Error('群 ID 必须是非空字符串或 null');
  }
  return value.trim();
}

function normalizeGroup(input) {
  if (input === null) return null;
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new Error('群信息必须是 JSON 对象或 null');
  }
  const group = {};
  for (const key of GROUP_TEXT_FIELDS) {
    if (!Object.hasOwn(input, key)) continue;
    if (typeof input[key] !== 'string') throw new Error('群字段 ' + key + ' 必须是字符串');
    group[key] = key === 'id' ? normalizeGroupId(input[key]) : input[key];
  }
  if (!group.id) throw new Error('群信息缺少群 ID');
  if (Object.hasOwn(input, 'url')) group.url = safeUrl(input.url);
  if (Object.hasOwn(input, 'members')) group.members = normalizeBotList(input.members);
  if (Object.hasOwn(input, 'roles')) group.roles = normalizeRoles(input.roles ?? {});
  if (Object.hasOwn(input, 'goalSent')) {
    if (typeof input.goalSent !== 'boolean') throw new Error('首条消息确认状态必须是布尔值');
    group.goalSent = input.goalSent;
  }
  return group;
}

export class TaskStore {
  constructor(filePath) {
    this.filePath = filePath;
    this.tasks = [];
    this._ensureLoaded();
  }

  _ensureLoaded() {
    const dir = path.dirname(this.filePath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    if (!fs.existsSync(this.filePath)) {
      this._saveAtomic([]);
      this.tasks = [];
      return;
    }
    try {
      const raw = fs.readFileSync(this.filePath, 'utf8');
      const parsed = JSON.parse(raw);
      this.tasks = Array.isArray(parsed)
        ? parsed.map((t) => ({
            ...t,
            roles: normalizeRoles(t.roles || {}),
            group: t.group || null,
            groupId: t.group?.id ?? t.groupId ?? null,
          }))
        : [];
    } catch {
      this.tasks = [];
    }
  }

  _saveAtomic(data) {
    const tmpPath = `${this.filePath}.${process.pid}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2), 'utf8');
    fs.renameSync(tmpPath, this.filePath);
  }

  list({ status, assignee } = {}) {
    return this.tasks.filter((t) => {
      if (status && t.status !== status) return false;
      if (assignee) {
        const members = collectUniqueMembers(t);
        if (t.assignee !== assignee && !members.includes(assignee)) return false;
      }
      return true;
    });
  }

  get(id) {
    return this.tasks.find((t) => t.id === id) || null;
  }

  create({ title, description = '', assignee = '', roles = {}, status = 'todo', source = 'ui' }) {
    const cleanTitle = String(title || '').trim();
    if (!cleanTitle) {
      throw new Error('title is required');
    }
    const safeStatus = VALID_STATUSES.includes(status) ? status : 'todo';
    const cleanRoles = normalizeRoles(roles);
    const cleanAssignee = String(assignee || '').trim() || cleanRoles.owner[0] || cleanRoles.rd[0] || '';
    const now = new Date().toISOString();
    const task = {
      id: `t_${crypto.randomBytes(4).toString('hex')}`,
      title: cleanTitle,
      description: String(description || '').trim(),
      status: safeStatus,
      assignee: cleanAssignee,
      roles: cleanRoles,
      group: null,
      groupId: null,
      source: String(source || 'ui').trim(),
      result: '',
      dispatchStatus: 'idle',
      createdAt: now,
      updatedAt: now,
    };
    this.tasks.unshift(task);
    this._saveAtomic(this.tasks);
    return task;
  }

  update(id, patch = {}) {
    const index = this.tasks.findIndex((task) => task.id === id);
    if (index < 0) return null;
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
      throw new Error('任务更新内容必须是 JSON 对象');
    }
    const current = this.tasks[index];
    const task = { ...current };

    if (patch.title !== undefined) {
      const nextTitle = String(patch.title).trim();
      if (nextTitle) task.title = nextTitle;
    }
    if (patch.description !== undefined) {
      task.description = String(patch.description).trim();
    }
    if (patch.status !== undefined) {
      if (!VALID_STATUSES.includes(patch.status)) {
        throw new Error('无效的任务状态：' + String(patch.status));
      }
      task.status = patch.status;
    }
    if (patch.assignee !== undefined) {
      task.assignee = String(patch.assignee).trim();
    }
    if (patch.roles !== undefined) {
      task.roles = normalizeRoles(patch.roles);
      if (!task.assignee) {
        task.assignee = task.roles.owner[0] || task.roles.rd[0] || '';
      }
    }
    const hasGroup = Object.hasOwn(patch, 'group');
    const hasGroupId = Object.hasOwn(patch, 'groupId');
    if (hasGroup) task.group = normalizeGroup(patch.group);
    if (hasGroupId) {
      task.groupId = normalizeGroupId(patch.groupId);
      if ((hasGroup || task.group) && task.groupId !== (task.group?.id ?? null)) {
        throw new Error('groupId 与群信息中的 id 不一致');
      }
      if (task.groupId && current.group?.id !== task.groupId
        && ['created', 'created_unsent'].includes(current.group?.status)) {
        throw new Error('任务已关联另一个真实群，请刷新后重试');
      }
    } else if (hasGroup) {
      task.groupId = task.group?.id ?? null;
    }
    if (patch.result !== undefined) {
      task.result = String(patch.result).trim();
    }
    if (patch.dispatchStatus !== undefined) {
      task.dispatchStatus = String(patch.dispatchStatus).trim();
    }

    task.updatedAt = new Date().toISOString();
    const next = this.tasks.slice();
    next[index] = task;
    this._saveAtomic(next);
    this.tasks = next;
    return task;
  }

  remove(id) {
    const idx = this.tasks.findIndex((t) => t.id === id);
    if (idx === -1) return false;
    this.tasks.splice(idx, 1);
    this._saveAtomic(this.tasks);
    return true;
  }
}
