import { describe, expect, it } from 'vitest'
import { planMemoryBatch } from '../../src/memory/apply.js'
import {
  PROJECT_POSITION_ENTRY_KEY,
  serializeSourceRefKey,
  type ActiveTaskExtra,
  type MemoryEntry,
  type MemoryOpBatch,
} from '../../src/memory/types.js'

const REF_T1 = {
  kind: 'task_turn' as const,
  project_id: 'proj-a',
  task_id: 't_01',
  turn_seq: 1,
  ts: '2026-11-25T01:00:00.000Z',
}

const REF_T2 = {
  kind: 'task_turn' as const,
  project_id: 'proj-a',
  task_id: 't_01',
  turn_seq: 2,
  ts: '2026-11-25T01:10:00.000Z',
}

const REF_OLDER = {
  kind: 'task_turn' as const,
  project_id: 'proj-a',
  task_id: 't_01',
  turn_seq: 1,
  ts: '2026-11-25T00:30:00.000Z',
}

const VALID_ACTIVE_TASK_EXTRA: ActiveTaskExtra = {
  task_id: 't_01',
  topic_id: 'omt_1',
  chat_id: 'oc_1',
  root_message_id: 'om_1',
  worker_session_id: 'sess_1',
  phase: 'active',
  current_agent: 'writer',
  next_step: '等待 checker 复核',
  confirmed_facts: [{ id: 'F1', text: '只改 src/memory/', source_turn: 1, status: 'active' }],
  non_goals: ['不改 src/lark/'],
  gate_types: ['command_pass'],
  checklist_path: 'data/projects/proj-a/t_01/checklist.md',
  counters: { auto_restart: 0, reject_streak: 0, gate_fail_streak: 0 },
  deviation_patterns: [],
}

const EXISTING_CALIBRATION: MemoryEntry = {
  id: 'mem_cal_1',
  bucket: 'calibration',
  entryKey: 'stone-robot',
  title: '石头指扫地机器人',
  body: '用户说的石头指石头扫地机器人而非自然界石头',
  extra: { wrong: '自然界石头', right: '石头扫地机器人' },
  status: 'active',
  supersededByKey: null,
  invalidatedReason: null,
  proofCount: 1,
  sourceRefs: [REF_T1],
  createdAt: REF_T1.ts,
  updatedAt: REF_T1.ts,
}

const EXISTING_TASK: MemoryEntry = {
  id: 'mem_task_1',
  bucket: 'active-tasks',
  entryKey: 't-01',
  title: '实现记忆层',
  body: '按 SQLite 真源实现记忆层核心',
  extra: VALID_ACTIVE_TASK_EXTRA as unknown as Record<string, unknown>,
  status: 'active',
  supersededByKey: null,
  invalidatedReason: null,
  proofCount: 1,
  sourceRefs: [REF_T1],
  createdAt: REF_T1.ts,
  updatedAt: REF_T1.ts,
}

describe('memory/apply (T1 纯函数硬校验)', () => {
  it('MEM-APL-01: 批内任一条 op 非法时整批原子拒绝，原状态零变更', () => {
    const before = [EXISTING_CALIBRATION]
    const snapshot = JSON.stringify(before)
    const batch: MemoryOpBatch = {
      scope: 'L1',
      project_id: 'proj-a',
      trigger_source: 'task_lifecycle',
      ops: [
        {
          op: 'add',
          bucket: 'calibration',
          entry_key: 'valid-entry',
          title: '合法条目',
          body: '合法正文内容',
          extra: { wrong: 'A', right: 'B' },
          source_ref: REF_T2,
        },
        {
          op: 'add',
          bucket: 'calibration',
          entry_key: 'INVALID_KEY!',
          title: '非法键',
          body: '正文',
          extra: { wrong: 'A', right: 'B' },
          source_ref: REF_T2,
        },
      ],
    }

    const res = planMemoryBatch(before, batch)
    expect(res.accepted).toBe(false)
    expect(JSON.stringify(before)).toBe(snapshot)
  })

  it('MEM-APL-02: 槽位唯一、同批冲突拒绝与重命名（invalidate旧 + add新）允许', () => {
    // add 撞已有 active key
    const dupAdd = planMemoryBatch([EXISTING_CALIBRATION], {
      scope: 'L1',
      project_id: 'proj-a',
      trigger_source: 'task_lifecycle',
      ops: [
        {
          op: 'add',
          bucket: 'calibration',
          entry_key: 'stone-robot',
          title: '重复槽位',
          body: '不同正文但同槽位',
          extra: { wrong: 'A', right: 'B' },
          source_ref: REF_T2,
        },
      ],
    })
    expect(dupAdd.accepted).toBe(false)

    // merge 找不到 active key
    const missingMerge = planMemoryBatch([EXISTING_CALIBRATION], {
      scope: 'L1',
      project_id: 'proj-a',
      trigger_source: 'task_lifecycle',
      ops: [
        {
          op: 'merge',
          bucket: 'calibration',
          entry_key: 'non-existent',
          body: '合并正文',
          source_ref: REF_T2,
        },
      ],
    })
    expect(missingMerge.accepted).toBe(false)

    // 同批先改后删同一 key
    const conflictBatch = planMemoryBatch([EXISTING_CALIBRATION], {
      scope: 'L1',
      project_id: 'proj-a',
      trigger_source: 'task_lifecycle',
      ops: [
        {
          op: 'merge',
          bucket: 'calibration',
          entry_key: 'stone-robot',
          body: '合并',
          source_ref: REF_T2,
        },
        {
          op: 'invalidate',
          bucket: 'calibration',
          entry_key: 'stone-robot',
          reason: '删除',
        },
      ],
    })
    expect(conflictBatch.accepted).toBe(false)

    // 重命名：同批 invalidate(old) + add(new) 允许
    const renameBatch = planMemoryBatch([EXISTING_CALIBRATION], {
      scope: 'L1',
      project_id: 'proj-a',
      trigger_source: 'task_lifecycle',
      ops: [
        {
          op: 'invalidate',
          bucket: 'calibration',
          entry_key: 'stone-robot',
          reason: '重命名为 roborock-brand',
        },
        {
          op: 'add',
          bucket: 'calibration',
          entry_key: 'roborock-brand',
          title: '石头指扫地机器人品牌',
          body: '用户说的石头指石头扫地机器人而非自然界石头',
          extra: { wrong: '自然界石头', right: '石头扫地机器人' },
          source_ref: REF_T2,
        },
      ],
    })
    expect(renameBatch.accepted).toBe(true)
  })

  it('MEM-APL-03: 引用池白名单与 L1/L2 跨层隔离校验', () => {
    const allowed = new Set([serializeSourceRefKey(REF_T1)])

    // 越界引用（REF_T2 不在白名单）
    const outOfPool = planMemoryBatch(
      [],
      {
        scope: 'L1',
        project_id: 'proj-a',
        trigger_source: 'task_lifecycle',
        ops: [
          {
            op: 'add',
            bucket: 'calibration',
            entry_key: 'term-a',
            title: '术语 A',
            body: '说明 A',
            extra: { wrong: 'x', right: 'y' },
            source_ref: REF_T2,
          },
        ],
      },
      { allowedSourceRefKeys: allowed },
    )
    expect(outOfPool.accepted).toBe(false)
    if (!outOfPool.accepted) {
      expect(outOfPool.reason).toContain('reference pool')
    }

    // L2 误用 task_turn 拒绝
    const wrongRefKind = planMemoryBatch([], {
      scope: 'L2',
      trigger_source: 'l2_rollup',
      ops: [
        {
          op: 'add',
          bucket: 'user-profile',
          entry_key: 'pref-1',
          title: '偏好 1',
          body: '用户偏好自主确认',
          extra: { domain: 'git', intervention: 'must_ask' },
          source_ref: REF_T1,
        },
      ],
    })
    expect(wrongRefKind.accepted).toBe(false)

    // L1 误写 L2 bucket 拒绝
    const wrongBucket = planMemoryBatch([], {
      scope: 'L1',
      project_id: 'proj-a',
      trigger_source: 'task_lifecycle',
      ops: [
        {
          op: 'add',
          bucket: 'user-profile',
          entry_key: 'pref-1',
          title: '偏好 1',
          body: '正文',
          extra: { domain: 'git', intervention: 'must_ask' },
          source_ref: REF_T1,
        },
      ],
    })
    expect(wrongBucket.accepted).toBe(false)
  })

  it('MEM-APL-04: 格式与长度红线（超长、Markdown 标题、代码块、非法换行）全部拒绝', () => {
    const cases = [
      { title: '字'.repeat(41), body: '正常正文' },
      { title: '正常标题', body: '字'.repeat(201) },
      { title: '# 标题', body: '正常正文' },
      { title: '正常标题', body: '正文含 ```ts 代码块```' },
      { title: '正常标题', body: '第一行\n第二行' },
      { title: '正常标题', body: '行分隔\u2028字符' },
    ]

    for (const c of cases) {
      const res = planMemoryBatch([], {
        scope: 'L1',
        project_id: 'proj-a',
        trigger_source: 'task_lifecycle',
        ops: [
          {
            op: 'add',
            bucket: 'calibration',
            entry_key: 'fmt-check',
            title: c.title,
            body: c.body,
            extra: { wrong: 'a', right: 'b' },
            source_ref: REF_T1,
          },
        ],
      })
      expect(res.accepted).toBe(false)
    }
  })

  it('MEM-APL-05: 7 分区 extra_json 契约校验（缺失或枚举错误拒绝）', () => {
    const badUserProfile = planMemoryBatch([], {
      scope: 'L2',
      trigger_source: 'l2_rollup',
      ops: [
        {
          op: 'add',
          bucket: 'user-profile',
          entry_key: 'u-1',
          title: '用户习惯',
          body: '正文',
          extra: { domain: 'git', intervention: 'invalid_enum' },
          source_ref: { kind: 'l1_entry', project_id: 'proj-a', entry_id: 'mem_1' },
        },
      ],
    })
    expect(badUserProfile.accepted).toBe(false)

    const badHabits = planMemoryBatch([], {
      scope: 'L2',
      trigger_source: 'l2_rollup',
      ops: [
        {
          op: 'add',
          bucket: 'collaboration-habits',
          entry_key: 'h-1',
          title: '红线',
          body: '正文',
          extra: { severity: 'hard', applies_to: [] },
          source_ref: { kind: 'l1_entry', project_id: 'proj-a', entry_id: 'mem_1' },
        },
      ],
    })
    expect(badHabits.accepted).toBe(false)

    // applies_to 已收窄为 planner / worker；router 读不到该桶，属死数据，必须拒
    const badRouter = planMemoryBatch([], {
      scope: 'L2',
      trigger_source: 'l2_rollup',
      ops: [
        {
          op: 'add',
          bucket: 'collaboration-habits',
          entry_key: 'h-2',
          title: '分派环节先出方案',
          body: '正文二',
          extra: { severity: 'hard', applies_to: ['router'] },
          source_ref: { kind: 'l1_entry', project_id: 'proj-a', entry_id: 'mem_1' },
        },
      ],
    })
    expect(badRouter.accepted).toBe(false)

    const badWorkflow = planMemoryBatch([], {
      scope: 'L1',
      project_id: 'proj-a',
      trigger_source: 'task_lifecycle',
      ops: [
        {
          op: 'add',
          bucket: 'workflow',
          entry_key: 'wf-writer',
          title: '写作工人',
          body: '负责代码实现',
          extra: { role: 'writer', is_entry: 'yes' },
          source_ref: REF_T1,
        },
      ],
    })
    expect(badWorkflow.accepted).toBe(false)
  })

  it('MEM-APL-06: 归一化文本防重与旧时间戳防倒灌拦截', () => {
    // 归一化文本与已有 active 完全重复
    const dupText = planMemoryBatch([EXISTING_CALIBRATION], {
      scope: 'L1',
      project_id: 'proj-a',
      trigger_source: 'task_lifecycle',
      ops: [
        {
          op: 'add',
          bucket: 'calibration',
          entry_key: 'another-key',
          title: '不同键名',
          body: '  用户说的石头指石头扫地机器人而非自然界石头  ',
          extra: { wrong: 'a', right: 'b' },
          source_ref: REF_T2,
        },
      ],
    })
    expect(dupText.accepted).toBe(false)
    if (!dupText.accepted) {
      expect(dupText.reason).toContain('duplicate normalized body')
    }

    // 旧时间戳覆盖更新的 active 条目
    const backfill = planMemoryBatch([EXISTING_CALIBRATION], {
      scope: 'L1',
      project_id: 'proj-a',
      trigger_source: 'task_lifecycle',
      ops: [
        {
          op: 'supersede',
          bucket: 'calibration',
          entry_key: 'stone-robot',
          title: '旧值倒灌',
          body: '试图用旧轮次覆盖新记忆',
          extra: { wrong: 'a', right: 'b' },
          reason: 'old turn',
          source_ref: REF_OLDER,
        },
      ],
    })
    expect(backfill.accepted).toBe(false)
    if (!backfill.accepted) {
      expect(backfill.reason).toContain('backfill rejected')
    }
  })

  it('MEM-APL-07: 键即身份的分区不按正文判重（同一句话开第二个任务 / 多角色同一说明）', () => {
    const secondTask = planMemoryBatch([EXISTING_TASK], {
      scope: 'L1',
      project_id: 'proj-a',
      trigger_source: 'task_lifecycle',
      caller: 'flow',
      ops: [
        {
          op: 'add',
          bucket: 'active-tasks',
          entry_key: 't-02',
          title: '实现记忆层',
          // 与 t-01 逐字相同：用户把同一句话又发了一次，这是两个任务
          body: EXISTING_TASK.body,
          extra: { ...VALID_ACTIVE_TASK_EXTRA, task_id: 't-02' },
          source_ref: { ...REF_T2, task_id: 't-02' },
        },
      ],
    })
    expect(secondTask.accepted).toBe(true)

    const secondRole = planMemoryBatch(
      [
        {
          ...EXISTING_TASK,
          bucket: 'workflow',
          entryKey: 'worker',
          title: '初始化流程（临时定义）',
          body: '初始化占位',
          extra: {
            role: 'worker',
            is_entry: true,
            expected_output: 'x',
            hands_off_to: ['worker'],
            max_reject_rounds: 0,
          },
        },
      ],
      {
        scope: 'L1',
        project_id: 'proj-a',
        trigger_source: 'task_lifecycle',
        caller: 'flow',
        ops: [
          {
            op: 'add',
            bucket: 'workflow',
            entry_key: 'reviewer',
            title: '初始化流程（临时定义）',
            body: '初始化占位',
            extra: {
              role: 'reviewer',
              is_entry: false,
              expected_output: 'x',
              hands_off_to: [],
              max_reject_rounds: 0,
            },
            source_ref: REF_T2,
          },
        ],
      },
    )
    expect(secondRole.accepted).toBe(true)
  })

  it('MEM-APL-07: maintenance 禁用 add，且非 flow 调用方不可改 active-tasks 代码独占字段', () => {
    const maintAdd = planMemoryBatch([], {
      scope: 'L1',
      project_id: 'proj-a',
      trigger_source: 'maintenance',
      ops: [
        {
          op: 'add',
          bucket: 'calibration',
          entry_key: 'new-in-maint',
          title: '瘦身期禁止新建',
          body: '正文',
          extra: { wrong: 'a', right: 'b' },
          source_ref: REF_T1,
        },
      ],
    })
    expect(maintAdd.accepted).toBe(false)

    // planner 试图修改 flow 独占的 phase 字段 → 拒绝
    const plannerTouchFlowField = planMemoryBatch([EXISTING_TASK], {
      scope: 'L1',
      project_id: 'proj-a',
      trigger_source: 'task_lifecycle',
      caller: 'planner',
      ops: [
        {
          op: 'merge',
          bucket: 'active-tasks',
          entry_key: 't-01',
          body: '更新进展',
          extra: { ...VALID_ACTIVE_TASK_EXTRA, phase: 'blocked' },
          source_ref: REF_T2,
        },
      ],
    })
    expect(plannerTouchFlowField.accepted).toBe(false)
    if (!plannerTouchFlowField.accepted) {
      expect(plannerTouchFlowField.reason).toContain('flow-owned')
    }

    // planner 仅更新 confirmed_facts / next_step → 允许
    const plannerValidUpdate = planMemoryBatch([EXISTING_TASK], {
      scope: 'L1',
      project_id: 'proj-a',
      trigger_source: 'task_lifecycle',
      caller: 'planner',
      ops: [
        {
          op: 'merge',
          bucket: 'active-tasks',
          entry_key: 't-01',
          body: '已完成核心模块，等待测试',
          extra: {
            ...VALID_ACTIVE_TASK_EXTRA,
            next_step: '跑 vitest',
            confirmed_facts: [
              ...VALID_ACTIVE_TASK_EXTRA.confirmed_facts,
              { id: 'F2', text: '全量单测通过', source_turn: 2, status: 'active' },
            ],
          },
          source_ref: REF_T2,
        },
      ],
    })
    expect(plannerValidUpdate.accepted).toBe(true)
  })

  it('MEM-APL-08: severity + applies_to 相同且标题高度相似时拒绝 add，要求 merge', () => {
    const existingHabit: MemoryEntry = {
      id: 'mem_habit_1',
      bucket: 'collaboration-preferences',
      entryKey: 'comments-in-chinese',
      title: '代码注释用中文',
      body: '本项目所有代码注释一律用中文书写，变量名保持英文',
      extra: { severity: 'hard', applies_to: ['worker'] },
      status: 'active',
      supersededByKey: null,
      invalidatedReason: null,
      proofCount: 1,
      sourceRefs: [REF_T1],
      origin: 'user',
      createdAt: REF_T1.ts,
      updatedAt: REF_T1.ts,
    }

    // 同义换措辞 → 拒绝
    const nearDup = planMemoryBatch([existingHabit], {
      scope: 'L1',
      project_id: 'proj-a',
      trigger_source: 'task_lifecycle',
      ops: [
        {
          op: 'add',
          bucket: 'collaboration-preferences',
          entry_key: 'chinese-comments-english-vars',
          title: '注释必须用中文',
          body: '本项目代码注释必须全用中文书写，变量名保持英文',
          extra: { severity: 'hard', applies_to: ['worker'] },
          source_ref: REF_T2,
        },
      ],
    })
    expect(nearDup.accepted).toBe(false)
    if (!nearDup.accepted) {
      expect(nearDup.reason).toContain('near-duplicate title')
      expect(nearDup.reason).toContain('use merge instead of add')
    }

    // 标题相似但 severity 不同 → 放行（不同严重等级是两件事）
    const diffSeverity = planMemoryBatch([existingHabit], {
      scope: 'L1',
      project_id: 'proj-a',
      trigger_source: 'task_lifecycle',
      ops: [
        {
          op: 'add',
          bucket: 'collaboration-preferences',
          entry_key: 'comments-chinese-soft',
          title: '注释尽量用中文',
          body: '注释建议中文，非强制',
          extra: { severity: 'soft', applies_to: ['worker'] },
          source_ref: REF_T2,
        },
      ],
    })
    expect(diffSeverity.accepted).toBe(true)

    // 标题相似但 applies_to 不同 → 放行
    const diffApplies = planMemoryBatch([existingHabit], {
      scope: 'L1',
      project_id: 'proj-a',
      trigger_source: 'task_lifecycle',
      ops: [
        {
          op: 'add',
          bucket: 'collaboration-preferences',
          entry_key: 'comments-chinese-planner',
          title: '注释用中文',
          body: '规划文档中的代码示例注释用中文',
          extra: { severity: 'hard', applies_to: ['planner'] },
          source_ref: REF_T2,
        },
      ],
    })
    expect(diffApplies.accepted).toBe(true)

    // 标题差异大 → 放行
    const differentTopic = planMemoryBatch([existingHabit], {
      scope: 'L1',
      project_id: 'proj-a',
      trigger_source: 'task_lifecycle',
      ops: [
        {
          op: 'add',
          bucket: 'collaboration-preferences',
          entry_key: 'plan-before-act',
          title: '先给方案再动手',
          body: '未获确认前不修改任何文件',
          extra: { severity: 'hard', applies_to: ['worker'] },
          source_ref: REF_T2,
        },
      ],
    })
    expect(differentTopic.accepted).toBe(true)
  })
})

describe('项目定位正文长度', () => {
  it(`超过 150 字被拒（entry_key = ${PROJECT_POSITION_ENTRY_KEY}）`, () => {
    const result = planMemoryBatch([], {
      scope: 'L1',
      project_id: 'proj-a',
      trigger_source: 'bootstrap',
      ops: [
        {
          op: 'add',
          bucket: 'calibration',
          entry_key: PROJECT_POSITION_ENTRY_KEY,
          title: '项目定位',
          body: '甲'.repeat(151),
          extra: { wrong: '项目定位尚未成文', right: '甲'.repeat(151) },
          source_ref: REF_T1,
        },
      ],
    })
    expect(result.accepted).toBe(false)
    expect(result.reason).toContain('150')
  })

  it('150 字以内放行', () => {
    const result = planMemoryBatch([], {
      scope: 'L1',
      project_id: 'proj-a',
      trigger_source: 'bootstrap',
      ops: [
        {
          op: 'add',
          bucket: 'calibration',
          entry_key: PROJECT_POSITION_ENTRY_KEY,
          title: '项目定位',
          body: '乙'.repeat(150),
          extra: { wrong: '项目定位尚未成文', right: '乙'.repeat(150) },
          source_ref: REF_T1,
        },
      ],
    })
    expect(result.accepted).toBe(true)
  })
})

