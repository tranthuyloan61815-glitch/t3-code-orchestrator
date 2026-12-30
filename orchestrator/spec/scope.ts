import type { BlueprintNode } from './blueprint.ts'

// 超限直接阻断，不截断后继续。相似度按规范化字符二元组计算，达到阈值即冲突。
export const SCOPE_PREFLIGHT_LIMITS = Object.freeze({
  promptCharacters: 16000,
  scopeEntries: 100,
  historyEntries: 5000,
  similarityThreshold: 0.75,
} as const)

export const SCOPE_OCCUPYING_STATUSES = Object.freeze(['reserved', 'active', 'frozen'] as const)
type ScopeStatus = (typeof SCOPE_OCCUPYING_STATUSES)[number] | 'closed' | 'handed_off'

// 只投影旧接口需要的字段；已关闭和已交接记录仅参加题目查重。
export type ScopeHistoryEntry = Readonly<{ status: ScopeStatus; scope: readonly string[] }> & (
  | Readonly<{ taskHash: string; prompt?: never }>
  | Readonly<{ prompt: string; taskHash?: never }>
)

// 路径按 NFKC、大小写和分隔符归一，按完整段比较。新文件也须绑定已核实的父目录身份。
export type ScopePath = Readonly<{
  path: string
  segments: readonly [string, ...string[]]
  parentIds: readonly string[]
  fileId: string | null
}>
export type ScopeOwner = Pick<BlueprintNode, 'id' | 'isolation' | 'readScope' | 'writeScope'>
export type ScopeConflict = Readonly<{
  code: 'invalid-path' | 'device-name' | 'reparse-point' | 'unknown-identity' | 'identity-changed'
    | 'same-path' | 'ancestor' | 'descendant' | 'alias' | 'read-write' | 'occupied'
    | 'unverified-baseline' | 'unverified-ownership' | 'unverified-exclusion' | 'out-of-scope'
    | 'duplicate-task' | 'similar-task' | 'similarity-unverified' | 'limit-exceeded'
  message: string
  ownerId: string
  path?: string
  otherOwnerId?: string
  otherPath?: string
  historyIndex?: number
  similarity?: number
}>

// 读写重叠仅允许只读快照或明确的先后顺序；工作树隔离不豁免跨所有者的写集互斥。
type ScopeReadEvidence =
  | Readonly<{ kind: 'snapshot'; readerId: string; baselineId: string }>
  | Readonly<{ kind: 'ordered'; beforeId: string; afterId: string }>
type ScopeIsolationEvidence =
  | Readonly<{ isolation: 'shared'; processOwnerId: string }>
  | Readonly<{ isolation: 'worktree'; parentCommit: string }>

export type ScopePreflightInput = Readonly<{
  candidate: ScopeOwner
  prompt: string
  potentialOwners: readonly ScopeOwner[]
  history: readonly ScopeHistoryEntry[]
  readEvidence: readonly ScopeReadEvidence[]
  isolationEvidence: ScopeIsolationEvidence | null
  baselineId: string | null
  parallel: boolean
  exclusionVerified: boolean
  // 只有摘要时不能据此排除近似题。
  similarityEvidence: 'approved-prompts' | 'trusted-index' | 'manual-review' | 'unavailable'
}>
export type ScopePreflightResult =
  | Readonly<{ decision: 'PASS'; taskHash: string; writeScope: readonly ScopePath[] }>
  | Readonly<{ decision: 'KEEP_NEON'; reason: string }>
  | Readonly<{ decision: 'BLOCK'; conflicts: readonly [ScopeConflict, ...ScopeConflict[]] }>

// 移动须复核两端；保留写入事件，以便识别写后复原。
export type ScopeChange =
  | Readonly<{ kind: 'added' | 'modified' | 'deleted' | 'staged' | 'untracked' | 'write'; path: string }>
  | Readonly<{ kind: 'moved'; from: string; to: string }>

export interface ScopeContract {
  // 拒绝盘符、网络路径、上跳、通配符、含糊尾点和设备名，查验重解析点及硬链接别名。
  resolve(ownerId: string, path: string): Promise<ScopePath | ScopeConflict>
  checkOwners(owners: readonly ScopeOwner[], evidence: readonly ScopeReadEvidence[]): Promise<readonly ScopeConflict[]>
  // 缺可靠基线禁止并行，缺可靠互斥禁止执行。只有 PASS 可在同一短锁内占位并立即更新历史。
  preflight(input: ScopePreflightInput): Promise<ScopePreflightResult>
  recheckOnOpen(ownerId: string, expected: ScopePath): Promise<readonly ScopeConflict[]>
  audit(owner: ScopeOwner, baselineId: string, changes: readonly ScopeChange[]): Promise<readonly ScopeConflict[]>
}
