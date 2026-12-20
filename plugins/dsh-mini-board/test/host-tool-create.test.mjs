// mini_board_create host 工具单测（2026-12-14，任务 t_e42ccca6）。
//
// 覆盖：仅 title 建单（不指派人员）、完整参数建单、负向校验（空/纯空白 title、
// 非法 status、autoDispatch 无派发对象且零落库）、roles 对象与扁平数组合并去重、
// autoDispatch/autoCreateGroup 副作用与优先级、注册日志与扁平 schema 形态锁、
// 注册与卸载回收（dispose 后无泄漏、双重 dispose 安全）。
//
// defineTool 走真实 @deepseek-ai/dsh-tools（profile workspace 包，node:module 钩子
// 解析，与 regression.test.mjs 的 schemastery 钩子同法）：schema 编译与参数校验
// 零 mock——负向用例实测 ToolArgsError，绝不以桩替代真实校验凑通过。
// 数据隔离：所有 TaskStore 均落 os.tmpdir() mkdtemp，绝不写生产 data/tasks.json。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { register, registerHooks } from 'node:module';
import { pathToFileURL } from 'node:url';

const ROOT = path.resolve(import.meta.dirname, '..');

// --- 加载真实 @deepseek-ai/dsh-tools（defineTool）：零污染钩子，缺包环境整体跳过 ---
const REAL_PKG_DIR = '/Users/mavis/.dsh/profiles/web/node_modules/@deepseek-ai/dsh-tools';
let toolsTargetUrl = '';
if (fs.existsSync(path.join(REAL_PKG_DIR, 'package.json'))) {
  const realPkg = JSON.parse(fs.readFileSync(path.join(REAL_PKG_DIR, 'package.json'), 'utf8'));
  const entry = realPkg.exports?.['.']?.import || realPkg.exports?.['.']?.default
    || realPkg.module || realPkg.main || 'index.js';
  toolsTargetUrl = pathToFileURL(fs.realpathSync(path.join(REAL_PKG_DIR, entry))).href;
}
const TOOLS_AVAILABLE = toolsTargetUrl !== '';
const toolsResolve = (specifier, context, nextResolve) => {
  if (specifier === '@deepseek-ai/dsh-tools' && TOOLS_AVAILABLE) {
    return { url: toolsTargetUrl, format: 'module', shortCircuit: true };
  }
  return nextResolve(specifier, context);
};
if (typeof registerHooks === 'function') {
  registerHooks({ resolve: toolsResolve });
} else {
  const hookSource = [
    'const TARGET = ' + JSON.stringify(toolsTargetUrl) + ';',
    'export function resolve(specifier, context, nextResolve) {',
    '  if (specifier === "@deepseek-ai/dsh-tools" && TARGET) {',
    '    return { url: TARGET, format: "module", shortCircuit: true };',
    '  }',
    '  return nextResolve(specifier, context);',
    '}',
  ].join('\n');
  register('data:text/javascript,' + encodeURIComponent(hookSource), import.meta.url);
}

const { apply } = await import(pathToFileURL(path.join(ROOT, 'src', 'index.mjs')).href);

function tmpDataFile() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-mini-board-create-test-'));
  return path.join(dir, 'tasks.json');
}

// t_39732d30：固定名册注入——默认 Bot 填充断言不得依赖真实宿主名册（随时间漂移）。
// 经 dsh.listBots()（resolveBotRoster 第一优先）注入，覆盖全部 6 个默认 Bot
//（qa 默认 'chief' 按名册归一为宿主真实名 'Chief'）。
const FIXED_ROSTER = [
  { id: 'b-antigravity', name: 'antigravity' },
  { id: 'b-codex', name: 'codex' },
  { id: 'b-minimax-pro', name: 'minimax-pro' },
  { id: 'b-minimax', name: 'minimax' },
  { id: 'b-chief', name: 'Chief' },
  { id: 'b-kimi', name: 'kimi' },
];
const fixedRosterCtx = () => makeCtx({ dsh: { listBots: async () => FIXED_ROSTER } });

// 假 ctx：tools 服务捕获注册定义并提供可回收 disposer；effect 按 CR-F1 语义
// （函数体立即执行、返回值是卸载 disposer）捕获全部回收函数；logger 捕获 note。
function makeCtx({ dsh, dsBotRoster, broadcastService } = {}) {
  const registered = [];
  const effectDisposers = [];
  const notes = [];
  const ctx = {
    inject: (_deps, cb) => {
      cb({
        webServer: { register: () => () => {} },
        tools: {
          register: (def) => {
            registered.push(def);
            return () => {
              const i = registered.indexOf(def);
              if (i >= 0) registered.splice(i, 1);
            };
          },
        },
        dsh,
        dsBotRoster,
        dsBroadcastInbox: broadcastService,
      });
    },
    effect: (fn) => {
      const disposer = fn();
      if (typeof disposer === 'function') effectDisposers.push(disposer);
      return disposer;
    },
    logger: {
      debug: (m) => notes.push(['debug', m]),
      info: (m) => notes.push(['info', m]),
      warn: (m) => notes.push(['warn', m]),
    },
  };
  return { ctx, registered, effectDisposers, notes };
}

// tools 注册在异步 inject 回调里完成（动态 import），轮询等待到位；
// 超时即失败——注册被跳过时 apply() 只 note('debug')，必须显式暴露而非假绿。
async function waitForRegistered(registered, count, { timeoutMs = 10000, notes = [] } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (registered.length < count && Date.now() < deadline) {
    await new Promise((resolve) => setImmediate(resolve));
  }
  if (registered.length < count) {
    const debugNotes = notes.filter(([level]) => level === 'debug').map(([, m]) => m).join('; ');
    throw new Error('host 工具注册不齐：' + registered.length + '/' + count + '；debug 日志：' + (debugNotes || '无'));
  }
  return true;
}

function findTool(registered, name) {
  return registered.find((t) => t.name === name) || null;
}

const SKIP_TOOLS = TOOLS_AVAILABLE ? false : '@deepseek-ai/dsh-tools 不在 profile，无法加载真实 defineTool';

test('注册：四个 host 工具齐备 + 注册日志文案 + 扁平 schema 形态锁', { skip: SKIP_TOOLS }, async () => {
  const dataFile = tmpDataFile();
  const { ctx, registered, notes } = makeCtx({});
  apply(ctx, { dataFile });
  await waitForRegistered(registered, 4, { notes });
  assert.deepEqual(registered.map((t) => t.name).sort(), ['mini_board_create', 'mini_board_list', 'mini_board_update', 'mini_broadcast_archive']);
  assert.ok(
    notes.some(([level, m]) => level === 'info' && m.includes('工具已注册：mini_board_list / mini_board_update / mini_board_create / mini_broadcast_archive')),
    '注册日志必须逐字包含「工具已注册：mini_board_list / mini_board_update / mini_board_create / mini_broadcast_archive」（note 自带 [dsh-mini-board] 前缀）',
  );
  // 扁平 schema 形态锁：provider 兼容红线——不得出现 $ref/oneOf/anyOf/allOf/const
  const create = findTool(registered, 'mini_board_create');
  const serialized = JSON.stringify(create.parameters);
  for (const banned of ['$ref', 'oneOf', 'anyOf', 'allOf', '"const"']) {
    assert.ok(!serialized.includes(banned), 'schema 不得含 ' + banned + '（plainToolSchema 兼容红线）');
  }
  assert.deepEqual(create.parameters.required, ['title'], '仅 title 必填');
});

test('仅传 title 建单：6 角色自动填默认、assignee 回落默认 Owner、不派发不建群、status=todo、source=host-tool', { skip: SKIP_TOOLS }, async () => {
  const dataFile = tmpDataFile();
  const { ctx, registered } = fixedRosterCtx();
  const api = apply(ctx, { dataFile });
  await waitForRegistered(registered, 4);
  const create = findTool(registered, 'mini_board_create');
  const out = JSON.parse(await create.execute({ title: '  仅标题测试任务  ' }, {}));
  assert.ok(out.task, '必须返回 task：' + JSON.stringify(out));
  const t = out.task;
  assert.equal(t.title, '仅标题测试任务', 'title 必须 trim');
  assert.match(t.id, /^t_[0-9a-f]{8}$/, 'id 形态 t_+8hex');
  assert.equal(t.status, 'todo');
  assert.equal(t.source, 'host-tool');
  // t_39732d30 契约 T1：roles 双缺席 → 按 ROLE_KEYS 顺序填 6 默认 Bot；
  // assignee 回退链 assignee → roles.owner[0] → roles.rd[0] 命中默认 Owner。
  assert.equal(t.assignee, 'antigravity', '未显式指派时 assignee 回落默认 Owner');
  assert.deepEqual(t.roles, { owner: ['antigravity'], pm: ['codex'], tl: ['minimax-pro'], rd: ['minimax'], qa: ['Chief'], uat: ['kimi'] }, '6 角色按序填默认（固定名册门禁，qa 归一为宿主真实名 Chief）');
  assert.equal(t.dispatchStatus, 'idle', '未触发派发');
  assert.equal(t.group, null, '未触发建群');
  assert.equal(api.store.list().length, 1, '恰好落库一条');
  const onDisk = JSON.parse(fs.readFileSync(dataFile, 'utf8'));
  assert.equal(onDisk.length, 1, '磁盘同步落库');
  assert.equal(onDisk[0].id, t.id);
});

test('完整参数建单：title + description + status + assignee + roles', { skip: SKIP_TOOLS }, async () => {
  const dataFile = tmpDataFile();
  const { ctx, registered } = fixedRosterCtx();
  const api = apply(ctx, { dataFile });
  await waitForRegistered(registered, 4);
  const create = findTool(registered, 'mini_board_create');
  const out = JSON.parse(await create.execute({
    title: '完整参数任务',
    description: '任务详情与验收标准',
    status: 'doing',
    assignee: 'minimax',
    owner: ['Chief'],
    rd: ['minimax'],
    qa: ['Chief'],
  }, {}));
  assert.ok(out.task, JSON.stringify(out));
  assert.equal(out.task.title, '完整参数任务');
  assert.equal(out.task.description, '任务详情与验收标准');
  assert.equal(out.task.status, 'doing');
  assert.equal(out.task.assignee, 'minimax');
  // 显式 owner/rd/qa 严格保留；缺席的 pm/tl/uat 按固定名册填默认（t_39732d30）。
  assert.deepEqual(out.task.roles, { owner: ['Chief'], pm: ['codex'], tl: ['minimax-pro'], rd: ['minimax'], qa: ['Chief'], uat: ['kimi'] });
  assert.equal(out.task.source, 'host-tool');
  assert.equal(api.store.get(out.task.id).description, '任务详情与验收标准');
});

test('负向校验：空/纯空白 title、非法 status、autoDispatch 无派发对象——显式报错且零落库', { skip: SKIP_TOOLS }, async () => {
  const dataFile = tmpDataFile();
  const { ctx, registered } = fixedRosterCtx();
  const api = apply(ctx, { dataFile });
  await waitForRegistered(registered, 4);
  const create = findTool(registered, 'mini_board_create');

  // schema required/类型校验（真实 defineTool 抛 ToolArgsError，显式不静默）
  await assert.rejects(() => create.execute({}, {}), /missing required property "title"/);
  await assert.rejects(() => create.execute({ title: 123 }, {}), /"title" must be a string/);
  await assert.rejects(() => create.execute({ title: 'x', autoDispatch: 'yes' }, {}), /"autoDispatch" must be a boolean/);

  // execute 层：空串/纯空白 title
  for (const bad of ['', '   ', '\t\n']) {
    const out = JSON.parse(await create.execute({ title: bad }, {}));
    assert.equal(out.error, 'title is required', 'title=' + JSON.stringify(bad));
    assert.equal(out.task, undefined);
  }

  // 非法 status：显式报错，绝不静默回落 todo（store.create 的回落被前置校验拦截）
  const badStatus = JSON.parse(await create.execute({ title: '非法状态', status: 'pending' }, {}));
  assert.match(badStatus.error, /invalid status: pending/);
  assert.match(badStatus.error, /todo \| plan \| doing \| done/);

  // autoDispatch=true 但无 assignee 且 6 角色全部显式跳过（L1 式空角色）：落库前报错，
  // 严禁半成品任务。t_39732d30：roles 缺席时会自动填默认、必有派发对象，
  // 「无对象」场景必须以显式跳过构造（显式键存在即为意图，绝不回填默认）。
  const noTarget = JSON.parse(await create.execute({ title: '派发无对象', autoDispatch: true, owner: [], pm: [], tl: [], rd: [], qa: [], uat: [] }, {}));
  assert.equal(noTarget.error, 'autoDispatch requires assignee');
  assert.equal(noTarget.task, undefined);

  // 以上负向用例全部零落库（内存与磁盘都不得增长）
  assert.equal(api.store.list().length, 0, '负向用例不得落库');
  assert.deepEqual(JSON.parse(fs.readFileSync(dataFile, 'utf8')), [], '磁盘不得出现任务');

  // 纯空白 status 视为未传：默认 todo（非报错路径）
  const emptyStatus = JSON.parse(await create.execute({ title: '空白状态', status: '   ' }, {}));
  assert.equal(emptyStatus.task.status, 'todo');
  assert.equal(api.store.list().length, 1);
});

test('roles 对象与扁平角色参数合并去重，条目 trim；缺席角色填默认', { skip: SKIP_TOOLS }, async () => {
  const dataFile = tmpDataFile();
  const { ctx, registered } = fixedRosterCtx();
  const api = apply(ctx, { dataFile });
  await waitForRegistered(registered, 4);
  const create = findTool(registered, 'mini_board_create');
  const out = JSON.parse(await create.execute({
    title: 'roles-合并',
    roles: { owner: [' Chief '], rd: ['codex'] },
    rd: ['minimax', 'codex'],
    qa: [],
  }, {}));
  assert.ok(out.task, JSON.stringify(out));
  // owner：roles 来源 trim；rd：两来源合并、codex 去重保序；qa：显式空保持 []
  // 绝不回填默认；缺席的 pm/tl/uat 填默认（t_39732d30）。
  assert.deepEqual(out.task.roles, { owner: ['Chief'], pm: ['codex'], tl: ['minimax-pro'], rd: ['codex', 'minimax'], qa: [], uat: ['kimi'] });

  // roles 传数组：schema 层（type: object）直接 ToolArgsError 拦截——显式不静默；
  // execute 内的 roles 形态防御分支为二道防线（defineTool 路径下不可达）。
  await assert.rejects(
    () => create.execute({ title: 'roles-坏', roles: ['Chief'] }, {}),
    /"roles" must be an object/,
  );
});

test('autoDispatch=true 且有 assignee：建单后立即派发（dsh.dispatch 被调，todo→doing）', { skip: SKIP_TOOLS }, async () => {
  const dataFile = tmpDataFile();
  const dispatchCalls = [];
  const dsh = { dispatch: async (spec) => { dispatchCalls.push(spec); } };
  const { ctx, registered } = makeCtx({ dsh });
  const api = apply(ctx, { dataFile });
  await waitForRegistered(registered, 4);
  const create = findTool(registered, 'mini_board_create');
  const out = JSON.parse(await create.execute({
    title: '派发任务', assignee: 'minimax', autoDispatch: true,
  }, {}));
  assert.ok(out.task, JSON.stringify(out));
  assert.equal(dispatchCalls.length, 1, '必须恰好派发一次');
  assert.equal(dispatchCalls[0].bot, 'minimax');
  assert.equal(dispatchCalls[0].taskId, out.task.id);
  assert.match(dispatchCalls[0].prompt, /派发任务/);
  assert.equal(out.task.status, 'doing', '派发后 todo→doing');
  assert.equal(out.task.dispatchStatus, 'dispatched');
  assert.equal(api.store.get(out.task.id).dispatchStatus, 'dispatched', '落库同步');
});

test('autoDispatch=true 无显式 assignee 但 roles.owner 有人：按 store.create 同口径回落后真实派发', { skip: SKIP_TOOLS }, async () => {
  const dataFile = tmpDataFile();
  const dispatchCalls = [];
  const dsh = { dispatch: async (spec) => { dispatchCalls.push(spec); } };
  const { ctx, registered } = makeCtx({ dsh });
  const api = apply(ctx, { dataFile });
  await waitForRegistered(registered, 4);
  const create = findTool(registered, 'mini_board_create');
  const out = JSON.parse(await create.execute({
    title: 'roles-回落派发', owner: ['Chief'], autoDispatch: true,
  }, {}));
  assert.ok(out.task, JSON.stringify(out));
  assert.equal(out.task.assignee, 'Chief', 'store.create 的 assignee→owner[0] 回落');
  assert.equal(dispatchCalls.length, 1);
  assert.equal(dispatchCalls[0].bot, 'Chief');
  assert.equal(out.task.dispatchStatus, 'dispatched', '真实派发而非静默跳过');
});

test('autoCreateGroup 优先于 autoDispatch（与 POST /api/tasks 一致），groupName 可自定义', { skip: SKIP_TOOLS }, async () => {
  const dataFile = tmpDataFile();
  const dispatchCalls = [];
  const groupCalls = [];
  const dsh = {
    dispatch: async (spec) => { dispatchCalls.push(spec); },
    listBots: async () => [{ id: 'chief-id', name: 'Chief' }, { id: 'minimax-id', name: 'minimax' }],
  };
  const dsBotRoster = {
    ensureMiniBoardRoom: async spec => {
      groupCalls.push(spec);
      return { status: 'created', room: { id: 'room-' + spec.taskId } };
    },
    sendMiniBoardFirstMessage: async input => ({
      status: 'confirmed', groupId: input.groupId, requestId: input.requestId,
    }),
  };
  const { ctx, registered } = makeCtx({ dsh, dsBotRoster });
  const api = apply(ctx, { dataFile });
  await waitForRegistered(registered, 4);
  const create = findTool(registered, 'mini_board_create');

  const out = JSON.parse(await create.execute({
    title: '建群优先', assignee: 'minimax', roles: { owner: ['minimax'], qa: ['Chief'] }, autoDispatch: true, autoCreateGroup: true, groupName: '自定义群名',
  }, {}));
  assert.ok(out.task, JSON.stringify(out));
  assert.equal(dispatchCalls.length, 0, 'autoCreateGroup 优先，autoDispatch 不得触发');
  assert.equal(groupCalls.length, 1);
  assert.equal(groupCalls[0].name, '自定义群名');
  assert.deepEqual(groupCalls[0].memberIds, ['minimax-id', 'chief-id']);
  assert.equal(groupCalls[0].adminId, 'minimax-id');
  assert.equal(out.task.group.status, 'created');
  assert.equal(out.task.group.id, 'room-' + out.task.id);
  assert.equal(out.task.group.goalSent, true);
  assert.equal(out.task.status, 'doing', '建群推进 todo→doing');

  // 不传 groupName：默认「[<任务id>] <标题>」
  const out2 = JSON.parse(await create.execute({
    title: '默认群名', roles: { owner: ['Chief'], rd: ['minimax'] }, autoCreateGroup: true,
  }, {}));
  assert.ok(out2.task, JSON.stringify(out2));
  assert.match(out2.task.group.name, /^\[t_[0-9a-f]{8}\] 默认群名$/);
});

test('autoCreateGroup=true 但无任何成员：显式报错（任务已建但未带群，与 HTTP 路径一致）', { skip: SKIP_TOOLS }, async () => {
  const dataFile = tmpDataFile();
  const { ctx, registered } = makeCtx({
    dsh: { listBots: async () => [{ id: 'chief-id', name: 'Chief' }] },
    dsBotRoster: {
      ensureMiniBoardRoom: async () => assert.fail('未通过人员校验不得调用桥接'),
      sendMiniBoardFirstMessage: async () => assert.fail('未建群不得首发'),
    },
  });
  const api = apply(ctx, { dataFile });
  await waitForRegistered(registered, 4);
  const create = findTool(registered, 'mini_board_create');
  const out = JSON.parse(await create.execute({ title: '建群无成员', autoCreateGroup: true }, {}));
  assert.match(out.error, /有效 Owner 及 2 至 12/);
  assert.equal(out.task, undefined);
  // createGroupForTask 先校验后落盘：任务本体已建但绝无 group 字段残留
  const tasks = api.store.list();
  assert.equal(tasks.length, 1);
  assert.equal(tasks[0].group, null);
  assert.equal(tasks[0].groupId, null);
});

test('卸载回收：effect disposer 执行后四个工具全部注销，双重 dispose 不抛', { skip: SKIP_TOOLS }, async () => {
  const dataFile = tmpDataFile();
  const { ctx, registered, effectDisposers } = makeCtx({});
  apply(ctx, { dataFile });
  await waitForRegistered(registered, 4);
  assert.equal(registered.length, 4);
  assert.ok(effectDisposers.length >= 3, '路由/巡检/工具等 disposer 必须被捕获');
  for (const dispose of effectDisposers) dispose();
  assert.equal(registered.length, 0, 'dispose 后工具注册必须全部回收（无泄漏）');
  for (const dispose of effectDisposers) dispose(); // 幂等：重复回收不抛
  assert.equal(registered.length, 0);
});

test('plan 缓存区任务不得 autoDispatch / autoCreateGroup：落盘前互斥拒绝且零落库', { skip: SKIP_TOOLS }, async () => {
  const dataFile = tmpDataFile();
  const c = makeCtx({});
  const api = apply(c.ctx, { dataFile });
  const { registered } = c;
  await waitForRegistered(registered, 4);
  const create = findTool(registered, 'mini_board_create');

  const viaDispatch = JSON.parse(await create.execute(
    { title: 'plan 派发', status: 'plan', autoDispatch: true, owner: ['antigravity'] }, {}));
  assert.match(viaDispatch.error, /plan 缓存区任务不能 autoDispatch\/autoCreateGroup/);

  const viaGroup = JSON.parse(await create.execute(
    { title: 'plan 建群', status: 'plan', autoCreateGroup: true, owner: ['antigravity'] }, {}));
  assert.match(viaGroup.error, /plan 缓存区任务不能 autoDispatch\/autoCreateGroup/);

  assert.equal(api.store.list().length, 0, '互斥拒绝不得落库');
  assert.deepEqual(JSON.parse(fs.readFileSync(dataFile, 'utf8')), []);
});

test('广播归档：逐条隔离——单条失败不丢已成功归档，失败条目原样保留', { skip: SKIP_TOOLS }, async () => {
  const okId = '11111111-1111-1111-1111-111111111111';
  const badId = '22222222-2222-2222-2222-222222222222';
  const broadcastService = {
    async archiveBroadcast({ id }) {
      if (id === badId) {
        throw Object.assign(new Error('forbidden'), { code: 'mini-board/forbidden' });
      }
      return { archived: true };
    },
  };
  const { ctx, registered } = makeCtx({ broadcastService });
  apply(ctx, { dataFile: tmpDataFile() });
  await waitForRegistered(registered, 4);
  const archive = findTool(registered, 'mini_broadcast_archive');
  const out = JSON.parse(await archive.execute({ ids: [okId, badId] }, { agent: { id: 'sess-1' } }));

  assert.equal(out.archived.length, 2);
  const ok = out.archived.find((o) => o.id === okId);
  const bad = out.archived.find((o) => o.id === badId);
  assert.equal(ok.archived, true);
  assert.equal(ok.success, true);
  assert.equal(bad.success, false);
  assert.ok(bad.error, '失败条目必须保留错误信息');
  assert.equal(out.failures.length, 1);
  assert.equal(out.failures[0].id, badId);
  assert.deepEqual(out.audit.ids, [okId, badId], '审计覆盖全部条目（含失败）');
  assert.equal(out.audit.sessionId, 'sess-1');
});
