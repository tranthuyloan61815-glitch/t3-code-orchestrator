import type { ApiContract, ApiPermission } from '../../../spec/api.ts'
import type { EventBus } from '../../../spec/events.ts'

export { API_ROUTES } from '../../../spec/api.ts'

type Route = keyof ApiContract
type RequestOf<K extends Route> = ApiContract[K]['request']
type Input<K extends Route> = RequestOf<K> extends { body: infer T } ? T : never
type Query<K extends Route> = RequestOf<K> extends { query: infer T } ? T : never
type Output<K extends Route> = Extract<ApiContract[K]['response'], { status: 200 | 201 | 202 }>['body']
type Snapshot = Output<'GET /api/v1/cycles/:id'>
type Blueprint = Input<'POST /api/v1/blueprints'>['blueprint']
type Resource = Output<'POST /api/v1/blueprints'>
type Template = Output<'GET /api/v1/templates'>['items'][number]
type MaybePromise<T> = T | Promise<T>
type Port<I, O> = (args: Readonly<{ projectId: string } & I>) => MaybePromise<O | null>

export interface BlueprintSummary {
  name: string
  tags: readonly string[]
  laneCount: number
  scopeCount: number
  roles?: readonly string[]
  models?: readonly string[]
  parallelism?: number
  risk?: string
}

/** 端口仅做本地判定或返回可见投影。缺失端口不能替代真实授权和内容复验。 */
export interface ApiHandlers {
  inspectBlueprint: Port<{
    blueprint: Blueprint
    operation: 'createBlueprint' | 'updateBlueprint' | 'publish' | 'import' | 'draft' | 'createTemplate'
  }, BlueprintSummary>
  decode: Port<{ format: 'json' | 'yaml'; input: string }, Blueprint>
  encode: Port<{ format: 'json' | 'yaml'; blueprint: Blueprint }, string>
  draft: Port<{ body: Input<'POST /api/v1/blueprints/draft'> }, Output<'POST /api/v1/blueprints/draft'>>
  check: Port<{
    operation: 'validate' | 'checkScopes'
    body: Input<'POST /api/v1/validate'>
  }, Omit<Output<'POST /api/v1/validate'>, 'draftSeq'>>
  templateMetadata: Port<{
    document: Input<'POST /api/v1/templates'>['blueprint']
    resource: Resource
  }, Template>
  validatePreset: Port<{ preset: Input<'POST /api/v1/presets'>['preset'] }, boolean>
  capabilities: Port<{ query: Query<'GET /api/v1/capabilities'> }, Output<'GET /api/v1/capabilities'>>
  admit: Port<
    | { operation: 'start'; body: Input<'POST /api/v1/cycles'>; snapshot?: undefined }
    | { operation: 'reset'; body: Input<'POST /api/v1/cycles/:id/reset'>; snapshot: Snapshot }
    | { operation: 'rework'; body: Input<'POST /api/v1/cycles/:id/rework'>; snapshot: Snapshot },
    boolean
  >
  diagnosis: Port<{
    snapshot: Snapshot
    query: Query<'GET /api/v1/cycles/:id/diagnosis'>
  }, Output<'GET /api/v1/cycles/:id/diagnosis'>>
  /** 读点固定到所给快照；由审计端按底层会话去重计数，分页只切分证据窗口。 */
  audit: Port<{
    snapshot: Snapshot
    query: Query<'GET /api/v1/cycles/:id/audit'>
  }, Output<'GET /api/v1/cycles/:id/audit'>>
}

declare const storeBrand: unique symbol
export interface MemoryStore {
  readonly [storeBrand]: true
  recordSnapshot(projectId: string, snapshot: Snapshot): Promise<void>
}
export declare function createMemoryStore(): MemoryStore

export interface ApiOptions {
  projectId: string
  authorize: (context: Readonly<{
    projectId: string
    permission: ApiPermission
    route: Route
    params: Readonly<Record<string, string>>
  }>) => MaybePromise<boolean>
  store: MemoryStore
  handlers?: Partial<ApiHandlers>
  events?: Pick<EventBus, 'stream'>
  maxBodyBytes?: number
  now?: () => number
}

export interface LocalApi {
  dispatch(request: Readonly<{
    method: 'GET' | 'POST' | 'PUT' | 'DELETE'
    path: string
    body?: unknown
    ifMatch?: string
    lastEventId?: string
  }>): Promise<ApiContract[Route]['response']>
  /** 仅绑定本机回环地址，端口由操作系统分配。 */
  listen(): Promise<{ origin: string; close(): Promise<void> }>
}

export declare function createApi(options: ApiOptions): LocalApi
