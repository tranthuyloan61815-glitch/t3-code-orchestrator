import type { ScopeContract } from '../../../spec/scope.ts'

export type { ScopeContract, ScopeOwner, ScopePath, ScopeConflict, ScopeHistoryEntry,
  ScopePreflightInput, ScopePreflightResult, ScopeChange } from '../../../spec/scope.ts'

// 实体标识必须覆盖所在设备和文件号；文件的链接数必须来自可靠的元数据。
export type ScopeEntity =
  | Readonly<{ kind: 'reparse-point' }>
  | Readonly<{ kind: 'directory'; id: string; reparse?: boolean }>
  | Readonly<{ kind: 'file'; id: string; links: number; reparse?: boolean }>

// 空串表示工作根。只有确认目标不存在时返回 null；无法核实时抛错或返回 undefined。
export type ScopeInspector = (path: string) =>
  ScopeEntity | null | undefined | Promise<ScopeEntity | null | undefined>

export type ScopeOptions = Readonly<{ baselineId?: string }> & (
  | Readonly<{ root: string; inspect?: never }>
  | Readonly<{ inspect: ScopeInspector; root?: never }>
)

// 注入可信基线后快照、预检和收尾审计必须匹配它。占位与历史更新属于外层短锁。
export declare function createScope(options: ScopeOptions): ScopeContract
