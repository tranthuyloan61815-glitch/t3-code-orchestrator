import type {
  Blueprint, BlueprintBindings, BlueprintCanvas, BlueprintEdge, BlueprintPoint, BlueprintVersion,
} from '../../../spec/blueprint.ts'

export declare const MAX_BYTES: number
export declare const MAX_DEPTH: number
export type Limits = Readonly<{ maxBytes?: number; maxDepth?: number }>
export type Source = string | Uint8Array
  | Readonly<{ format: 'json'; text: string }>
  | Readonly<{ format: 'json'; bytes: Uint8Array }>

export declare class BlueprintError extends Error {
  constructor(code: string, message: string, path?: string)
  readonly code: string
  readonly path: string
  readonly line?: number
  readonly column?: number
}

export type Issue = Readonly<{
  code: string
  message: string
  path: string
  line?: number
  column?: number
}>
type Invalid = Readonly<{ status: 'invalid'; issues: readonly [Issue, ...Issue[]] }>
type Valid = Readonly<{ status: 'valid'; blueprint: Blueprint }>
export type Future<S extends Source = Source> = Readonly<{
  status: 'read-only'
  schemaVersion: number
  source: S
}>
export type DecodeResult<S extends Source = Source> =
  | Valid
  | Future<S>
  | (Invalid & Readonly<{ source: S }>)
export type EncodeResult = Invalid | Readonly<{ status: 'valid'; text: string }>
export type BindResult = Invalid | Readonly<{ status: 'valid'; values: BlueprintBindings }>

// 校验通过时返回独立副本，失败抛出含字段路径的中文错误。
export declare function validate(blueprint: unknown, limits?: Limits): Blueprint
export declare function decode<S extends Source>(source: S, limits?: Limits): DecodeResult<S>
export declare function encode(blueprint: unknown, format?: 'json'): EncodeResult
export declare function bind(blueprint: Blueprint, supplied?: BlueprintBindings): BindResult
export declare function migrate<S extends Source>(future: Future<S>): Invalid & Readonly<{ source: S }>
export declare const codec: Readonly<{
  decode: typeof decode
  encode: typeof encode
  bind: typeof bind
  migrate: typeof migrate
}>

export type Draft<S extends Source = Source> =
  | (Valid & Readonly<{ source: S; publishable: true }>)
  | ((Future<S> | Invalid) & Readonly<{ source: S; blueprint: Blueprint; publishable: false }>)
export declare function updateDraft<S extends Source>(
  previous: Blueprint, source: S, limits?: Limits,
): Draft<S>

type Editable<T> = { -readonly [K in keyof T]: Editable<T[K]> }
export type CanvasView = {
  readonly source: Blueprint
  viewport: Editable<BlueprintCanvas['viewport']>
  groups: Editable<BlueprintCanvas['groups']>
  nodes: {
    id: string
    position: Editable<BlueprintPoint>
    groupId?: string
    hidden: boolean
  }[]
  edges: Editable<Pick<BlueprintEdge,
    'id' | 'source' | 'target' | 'sourceHandle' | 'targetHandle' | 'waypoints'
  >>[]
}
export declare function toCanvas(blueprint: Blueprint, limits?: Limits): CanvasView
export declare function fromCanvas(view: CanvasView, limits?: Limits): Blueprint
export declare function toForm(blueprint: Blueprint, limits?: Limits): Editable<Blueprint>
export declare function fromForm(form: unknown, limits?: Limits): Blueprint

// 快照包括全部布局，版本号仅出现在外壳。
export declare function projectVersion(blueprint: Blueprint, revision: number): BlueprintVersion
export declare function encodeVersion(version: BlueprintVersion): string
export declare function decodeVersion(source: Source, limits?: Limits): BlueprintVersion
