export const SCENES = [
  {
    id: 'decisions',
    label: '正常 · 多 Profile（Gemini + GPT-6 Luna）',
    description: '预置内置跟随主会话、Gemini Decision 1、GPT-6 Luna（Responses）与 OpenAI Decisions。',
  },
  {
    id: 'session',
    label: '正常 · 跟随主会话',
    description: '当前生效为内置跟随主会话，可切换查看或测试其他 Profile。',
  },
  {
    id: 'slow',
    label: '慢响应 · 加载与保存中',
    description: '加载、保存和测试延迟 2 秒，统计延迟 1 秒，可在等待时编辑或切换场景。',
  },
  { id: 'load-error', label: '配置加载失败', description: '配置接口返回 HTTP 503；恢复接口后重新加载。' },
  { id: 'save-error', label: '保存失败', description: '保存返回 HTTP 503；恢复接口后可保留草稿重试。' },
  {
    id: 'invalid',
    label: '无效配置 · 修复',
    description: '存在损坏的 Profile 地址与模型，列表中标红提示并要求修复后保存。',
  },
  {
    id: 'multiline',
    label: '多行规则',
    description: '包含空行、缩进、中文与英文的规则；保存和重新加载后内容应逐字保留。',
  },
  { id: 'test-error', label: '测试接口失败', description: '测试请求返回 HTTP 503，可恢复接口后重试。' },
  { id: 'test-mixed', label: '测试结果含失败', description: '合成结果包括放行、拒绝和单个场景失败。' },
  { id: 'stats-error', label: '统计接口失败', description: '统计请求返回 HTTP 503；恢复后下次轮询显示统计。' },
  {
    id: 'stats-empty',
    label: '暂无统计',
    description: '评审次数为零时仍显示底部状态栏，点开后展示初始计数与当前评审 Profile。',
  },
] as const

export type SceneId = (typeof SCENES)[number]['id']

export function isSceneId(value: unknown): value is SceneId {
  return SCENES.some((scene) => scene.id === value)
}

export interface PreviewSession {
  id: string
  scene: SceneId
}
