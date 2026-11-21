/**
 * 坐标系统（docs/architecture.md §1）。
 *
 * 用户定位「一条工作」靠两个信息叠加：
 *   项目 → 一个 bot；任务 → 一个话题；场地 → 所有 bot 共用的同一个群。
 *
 * 边界：纯类型，零依赖，零校验逻辑。
 */

/** 项目：对应飞书里的一个 bot */
export interface Project {
  id: string
  name: string
  /** 飞书 app id（cli_…），不是 chat id */
  botId: string
}

/** 任务：对应群里的一个话题（thread） */
export interface Task {
  id: string
  projectId: string
  /** 飞书 thread_id（omt_…） */
  topicId: string
  title: string
}

/** 场地：所有项目 bot 共用的那一个群 */
export interface Site {
  /** 飞书 chat_id（oc_…） */
  chatId: string
}

/** 一条消息的坐标：必有项目，任务可能尚未判定出来 */
export interface Coordinates {
  project: Project
  task?: Task
}
