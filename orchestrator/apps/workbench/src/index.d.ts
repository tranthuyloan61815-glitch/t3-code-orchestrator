import type { TemplateMetadata } from '../../../spec/templates-catalog.ts';
import type { WorkbenchViewModel } from '../../../spec/view-models.ts';

export type WorkbenchSection = 'recent' | 'builtin' | 'team' | 'presets' | 'archived' | 'favorites';
export type WorkbenchRole = 'Planner' | 'Worker' | 'Reviewer';
export type WorkbenchRisk = '低' | '中' | '高' | '未知';
export type ImportFormat = 'json' | 'yaml';

export interface VersionRef {
  readonly id: string;
  readonly revision: number;
}

export interface RunLocation {
  readonly cycleId: string;
  readonly seq: number;
  readonly nodeId?: string;
  readonly laneId?: string;
  readonly attemptId?: string;
}

export interface BudgetLimits {
  readonly calls: number;
  readonly assistantTurns: number;
  readonly inputTokens: number;
}

export interface BlueprintNodeDraft {
  readonly id: string;
  readonly type: string;
  readonly name: string;
  readonly params?: Readonly<Record<string, unknown>>;
  readonly position?: Readonly<{ readonly x: number; readonly y: number }>;
  readonly readScope?: readonly string[];
  readonly writeScope?: readonly string[];
  readonly isolation?: string;
  readonly retryPolicy?: Readonly<Record<string, unknown>>;
  readonly pirtenGuard?: Readonly<Record<string, unknown>>;
  readonly providerInstanceId?: string;
  readonly model?: string;
  readonly options?: Readonly<Record<string, unknown>>;
  readonly promptTemplate?: string;
  readonly budgetPolicy?: BudgetLimits;
  readonly presetRef?: VersionRef;
}

export interface BlueprintEdgeDraft {
  readonly id: string;
  readonly source: string;
  readonly target: string;
  readonly sourceHandle?: string;
  readonly targetHandle?: string;
}

export interface BlueprintDraftDocument {
  readonly schemaVersion: 1;
  readonly name: string;
  readonly tags?: readonly string[];
  readonly variables?: readonly unknown[] | Readonly<Record<string, unknown>>;
  readonly supervisor?: Readonly<Record<string, unknown>>;
  readonly guardrails?: Readonly<Record<string, unknown>>;
  readonly canvas?: Readonly<Record<string, unknown>>;
  readonly nodes: readonly BlueprintNodeDraft[];
  readonly edges: readonly BlueprintEdgeDraft[];
  readonly extensions?: Readonly<Record<string, unknown>>;
}

export interface RolePreset {
  readonly id: string;
  readonly revision: number;
  readonly projectId?: string;
  readonly name: string;
  readonly role: WorkbenchRole;
  readonly tags: readonly string[];
  readonly goal: string;
  readonly promptTemplate: string;
  readonly acceptance: readonly string[];
  readonly budgetPolicy: BudgetLimits;
}

export interface TemplateCatalogItem extends VersionRef {
  readonly name: string;
  readonly source: 'builtin' | 'team';
  readonly blueprintRef?: VersionRef;
  readonly archived?: boolean;
  readonly description: string;
  readonly guidance: string;
  readonly tags: readonly string[];
  readonly risk: string;
  readonly blueprint: BlueprintDraftDocument | null;
  readonly requirements: readonly string[];
  readonly missingCapabilities: readonly string[];
  readonly baselineRequirement: string;
  readonly versionDiff: readonly string[];
  readonly lastRun: RunLocation | null;
  readonly laneCount: number;
  readonly exclusiveScopeCount: number;
  readonly gates: readonly string[];
  readonly roles: readonly WorkbenchRole[];
  readonly models: readonly string[];
}

export interface DraftRow {
  readonly id: string;
  readonly model: string;
  readonly read: string;
  readonly write: string;
}

export interface WizardDraft {
  readonly id: string;
  readonly revision: number;
  readonly projectId: string;
  readonly baseline: string;
  readonly mode: 'mock';
  readonly templateRef: VersionRef | null;
  readonly blueprintRef: VersionRef | null;
  readonly missingCapabilities: readonly string[];
  readonly blueprint: BlueprintDraftDocument;
  readonly goal: string;
  readonly acceptance: string;
  readonly strategy: 'general' | 'engineering';
  readonly bindings: Readonly<Record<string, string>>;
  readonly review: boolean;
  readonly scopeConfirmed: boolean;
  readonly permissionsConfirmed: boolean;
  readonly budget: BudgetLimits;
  readonly rows: readonly DraftRow[];
}

export interface DraftIssue {
  readonly step: number;
  readonly field: string;
  readonly message: string;
  readonly key?: string;
  readonly index?: number;
  readonly otherIndex?: number;
  readonly nodeIds?: readonly string[];
}

export type ImportPreviewResult =
  | Readonly<{
      readonly ok: true;
      readonly readOnly: true;
      readonly input: string;
      readonly version: number;
    }>
  | Readonly<{
      readonly ok: true;
      readonly readOnly: false;
      readonly input: string;
      readonly preview: BlueprintDraftDocument;
      readonly taskCount: number;
      readonly laneCount: number;
      readonly permissionChanges: readonly string[];
      readonly missingCapabilities: readonly string[];
    }>
  | Readonly<{
      readonly ok: false;
      readonly input: string;
      readonly error: Readonly<{
        readonly message: string;
        readonly line: number;
        readonly column: number;
      }>;
    }>;

export interface WorkbenchProjectInput {
  readonly id: string;
  readonly name?: string;
  readonly environment?: string;
  readonly baseline?: string;
  readonly mode?: 'mock' | 'real';
  readonly capabilities?: readonly string[];
  readonly presets?: readonly RolePreset[];
  readonly templates?: readonly (VersionRef & {
    readonly projectId?: string;
    readonly name: string;
    readonly source: 'team';
    readonly blueprintRef: VersionRef;
    readonly archived?: boolean;
    readonly tags?: readonly string[];
    readonly risk?: string;
    readonly description?: string;
    readonly requirements?: readonly string[];
    readonly missingCapabilities?: readonly string[];
    readonly baselineRequirement?: string;
    readonly versionDiff?: readonly string[];
    readonly lastRun?: RunLocation | null;
  })[];
  readonly blueprints?: readonly (VersionRef & {
    readonly projectId?: string;
    readonly blueprint: BlueprintDraftDocument;
  })[];
}

export interface WorkbenchProjectState {
  readonly id: string;
  readonly name: string;
  readonly environment: string;
  readonly baseline: string;
  readonly mode: 'mock' | 'real';
  readonly capabilities: readonly string[];
  readonly drafts: readonly WizardDraft[];
  readonly recent: readonly VersionRef[];
  readonly favorites: readonly VersionRef[];
  readonly presets: readonly RolePreset[];
  readonly catalog: readonly TemplateCatalogItem[];
}

export interface WorkbenchFilters {
  readonly tag?: string;
  readonly role?: string;
  readonly model?: string;
  readonly parallelism?: string;
  readonly risk?: string;
}

export interface WorkbenchState {
  readonly projects: readonly WorkbenchProjectState[];
  readonly projectId: string;
  readonly section: WorkbenchSection;
  readonly filters: WorkbenchFilters;
  readonly search: string;
  readonly selectedTemplate: VersionRef | null;
  readonly draftId: string | null;
  readonly step: number;
  readonly validatedRevision: number | null;
  readonly preflight: Readonly<{ readonly enabled: true } | { readonly enabled: false; readonly reason: string }> | null;
  readonly history: readonly WizardDraft[];
  readonly future: readonly WizardDraft[];
  readonly simulation: Readonly<{
    readonly mode: 'mock';
    readonly revision: number;
    readonly laneCount: number;
    readonly nodes: readonly string[];
  }> | null;
  readonly importDialog: Readonly<{
    readonly format: ImportFormat;
    readonly input: string;
    readonly result: ImportPreviewResult | null;
  }> | null;
  readonly preset: Readonly<{ readonly id: string; readonly revision: number; readonly nodeId: string }> | null;
  readonly notice: string;
  readonly issues: readonly DraftIssue[];
}

export type WorkbenchAction =
  | { readonly type: 'switchProject'; readonly projectId: string }
  | {
      readonly type: 'refresh';
      readonly projectId: string;
      readonly templates?: WorkbenchProjectInput['templates'];
      readonly blueprints?: WorkbenchProjectInput['blueprints'];
    }
  | { readonly type: 'section'; readonly section: WorkbenchSection }
  | { readonly type: 'search'; readonly value: string }
  | { readonly type: 'filter'; readonly key: keyof WorkbenchFilters; readonly value: string }
  | { readonly type: 'clearFilters' }
  | { readonly type: 'select'; readonly id: string; readonly revision: number }
  | { readonly type: 'favorite'; readonly id: string; readonly revision: number }
  | { readonly type: 'copy'; readonly id?: string; readonly revision?: number }
  | { readonly type: 'openDraft'; readonly draftId: string; readonly projectId?: string }
  | { readonly type: 'openImport' }
  | { readonly type: 'importText'; readonly input?: string; readonly format?: ImportFormat }
  | { readonly type: 'previewImport'; readonly input?: string; readonly format?: ImportFormat }
  | { readonly type: 'confirmImport' }
  | { readonly type: 'escape' }
  | {
      readonly type: 'edit';
      readonly field: 'goal' | 'acceptance' | 'strategy' | 'binding' | 'budget' | 'scopeConfirmed' | 'permissionsConfirmed' | 'count' | 'model' | 'read' | 'write';
      readonly value: unknown;
      readonly index?: number;
      readonly key?: string;
      readonly projectId?: string;
      readonly draftId?: string;
    }
  | { readonly type: 'undo' }
  | { readonly type: 'redo' }
  | { readonly type: 'save' }
  | { readonly type: 'previous' }
  | { readonly type: 'goTo'; readonly step: number }
  | { readonly type: 'next' }
  | { readonly type: 'validate' }
  | { readonly type: 'simulate' }
  | { readonly type: 'start' }
  | { readonly type: 'previewPreset'; readonly id: string; readonly revision: number; readonly nodeId: string }
  | { readonly type: 'applyPreset'; readonly fields: readonly ('goal' | 'acceptance' | 'promptTemplate' | 'budgetPolicy')[] };

export interface WorkbenchStoreOptions {
  readonly projects?: readonly WorkbenchProjectInput[];
  readonly projectId?: string;
  readonly onSave?: (draft: WizardDraft) => void;
  readonly preflight?: (draft: WizardDraft) => { readonly enabled: true } | { readonly enabled: false; readonly reason: string } | null;
  readonly onStart?: (draft: WizardDraft) => void;
}

export interface WorkbenchStore {
  getState(): WorkbenchState;
  subscribe(listener: (state: WorkbenchState) => void): () => void;
  dispatch(action: WorkbenchAction): WorkbenchState;
}

export declare const BUILTIN_TEMPLATES: readonly TemplateMetadata[];
export declare const builtins: readonly TemplateCatalogItem[];
export declare const roles: Readonly<Record<WorkbenchRole, string>>;
export declare const limits: BudgetLimits;
export declare const sections: Readonly<Record<WorkbenchSection, string>>;
export declare const steps: readonly string[];
export declare const maxBytes: number;
export declare const allowedTypes: ReadonlySet<string>;
export declare const gateNames: Readonly<Record<string, string>>;

export declare function freeze<T>(value: T): T;
export declare function ref(item: VersionRef): VersionRef;
export declare function same(a: VersionRef | null | undefined, b: VersionRef | null | undefined): boolean;
export declare function strings(values: unknown): string[];
export declare function unique<T>(values: Iterable<T>): T[];
export declare function modelNodes(bp: BlueprintDraftDocument): BlueprintNodeDraft[];
export declare function lanes(bp: BlueprintDraftDocument): BlueprintNodeDraft[];
export declare function scrub<T>(value: T): T;
export declare function copyBlueprint(input: BlueprintDraftDocument): BlueprintDraftDocument;
export declare function buildBlueprint(index: number, count: number): BlueprintDraftDocument;
export declare function gaps(bp: BlueprintDraftDocument): string[];
export declare function card(item: Omit<TemplateCatalogItem, 'laneCount' | 'exclusiveScopeCount' | 'gates' | 'roles' | 'models'>, project: { readonly capabilities: readonly string[] }): TemplateCatalogItem;
export declare function permissionChanges(blueprint: BlueprintDraftDocument): string[];
export declare function checkBlueprint(blueprint: BlueprintDraftDocument): BlueprintDraftDocument;
export declare function previewImport(input: string | Uint8Array, format?: ImportFormat): ImportPreviewResult;
export declare function makeDraft(item: { readonly blueprint: BlueprintDraftDocument; readonly source?: 'builtin' | 'team'; readonly id?: string; readonly revision?: number; readonly blueprintRef?: VersionRef; readonly missingCapabilities: readonly string[] }, project: { readonly id: string; readonly baseline: string }, id: string): WizardDraft;
export declare function editDraft(draft: WizardDraft, edit: { readonly field: string; readonly value: unknown; readonly index?: number; readonly key?: string }): WizardDraft;
export declare function validateDraft(draft: WizardDraft): readonly DraftIssue[];
export declare function draftPreview(draft: WizardDraft, project: { readonly baseline: string; readonly mode: 'mock' | 'real' }, validated: boolean, preflight: WorkbenchState['preflight']): NonNullable<WorkbenchViewModel['preview']>;
export declare function createStore(options?: WorkbenchStoreOptions): WorkbenchStore;
export declare function selectWorkbench(state: WorkbenchState): WorkbenchViewModel;
export declare function currentProject(state: WorkbenchState): WorkbenchProjectState;
export declare function currentDraft(state: WorkbenchState): WizardDraft | null;
export declare function selected(state: WorkbenchState): TemplateCatalogItem | undefined;
export declare function visible(state: WorkbenchState): TemplateCatalogItem[];
export declare function visiblePresets(state: WorkbenchState): RolePreset[];
