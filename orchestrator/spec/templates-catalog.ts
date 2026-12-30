type VersionRef = Readonly<{ id: string; revision: number }>;

// 模板版本和蓝图版本独立。团队项按 blueprintRef 读取指定版本，复制时清除运行绑定和授权。
export type TemplateMetadata = VersionRef & { readonly name: string } & (
  | { readonly source: 'builtin'; readonly blueprintRef?: never }
  | { readonly source: 'team'; readonly blueprintRef: VersionRef }
);

export const BUILTIN_TEMPLATES = [
  { id: 'quick-fix', name: '单路快修', source: 'builtin', revision: 1 },
  { id: 'parallel-4', name: '4 路并行开发 + 串行构建', source: 'builtin', revision: 1 },
  { id: 'unattended-16', name: '16 路全自动无人值守闭环', source: 'builtin', revision: 1 },
  { id: 'cross-model-review', name: '多模型交叉审查', source: 'builtin', revision: 1 },
] as const satisfies readonly TemplateMetadata[];

for (const template of BUILTIN_TEMPLATES) Object.freeze(template);
Object.freeze(BUILTIN_TEMPLATES);
