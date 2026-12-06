// 可观察效果：工具结果声明「这个结果值得让用户看到什么」。
// 合同：id 是目标身份。同一目标重复出现时必须复用同一 id，否则界面无法归并或复用已打开的标签。
// kind=url 使用 url，其余 kind 使用 path。path 是工作区相对路径。
// present=auto 表示界面直接打开，manual 表示只亮出入口。focus=take 切到激活标签，keep 只在标签栏亮起。
const observationKinds = new Set(['url', 'file', 'image', 'document', 'graph']);
const observationPresents = new Set(['auto', 'manual']);
const observationFocuses = new Set(['take', 'keep']);

function isObservation(value: unknown): value is ToolObservation {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const item = value as Record<string, unknown>;
  if (typeof item.id !== 'string' || !item.id || typeof item.title !== 'string' || !item.title) return false;
  if (!observationKinds.has(item.kind as string) || !observationPresents.has(item.present as string) || !observationFocuses.has(item.focus as string)) return false;
  if (item.operation !== undefined && item.operation !== 'created' && item.operation !== 'modified') return false;
  if (item.attribution !== undefined && item.attribution !== 'exact' && item.attribution !== 'shared') return false;
  return item.kind === 'url' ? typeof item.url === 'string' && item.url !== '' : typeof item.path === 'string' && item.path !== '';
}

// 扩展在自己的 output schema 里引用它。字段与 ToolObservation 一一对应。
export const observationSchema = {
  type: 'array',
  items: {
    type: 'object',
    properties: {
      id: { type: 'string', minLength: 1 },
      kind: { type: 'string', enum: ['url', 'file', 'image', 'document', 'graph'] },
      title: { type: 'string', minLength: 1 },
      url: { type: 'string', minLength: 1 },
      path: { type: 'string', minLength: 1 },
      present: { type: 'string', enum: ['auto', 'manual'] },
      focus: { type: 'string', enum: ['take', 'keep'] },
      operation: { type: 'string', enum: ['created', 'modified'] },
      attribution: { type: 'string', enum: ['exact', 'shared'] },
    },
    required: ['id', 'kind', 'title', 'present', 'focus'],
    additionalProperties: false,
  },
};

// 任一目标不合规就整体丢弃：界面拿到半份观察清单比没有更糟。
export function readObservations(value: unknown): ToolObservation[] | undefined {
  if (!Array.isArray(value) || !value.length) return undefined;
  return value.every(isObservation) ? value as ToolObservation[] : undefined;
}

export type ToolObservation = {
  id: string;
  kind: 'url' | 'file' | 'image' | 'document' | 'graph';
  title: string;
  url?: string;
  path?: string;
  present: 'auto' | 'manual';
  focus: 'take' | 'keep';
  // 仅 kind=file 使用：文件发生了什么变化，以及是否可能由多个步骤产生。
  operation?: 'created' | 'modified';
  attribution?: 'exact' | 'shared';
};
