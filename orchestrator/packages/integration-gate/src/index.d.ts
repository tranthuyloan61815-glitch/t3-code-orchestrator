export type GateStep = 'CHECK' | 'SMOKE' | 'COMMIT';
export type GateStatus = 'COMMITTED' | 'SKIPPED' | 'CIRCUIT_OPEN';
export type GateStepStatus = 'PENDING' | 'PASS' | 'FAIL' | 'SKIPPED' | 'UNKNOWN';
export type GateReason = 'GATE' | 'EVIDENCE' | 'AUTHORIZATION' | 'SCHEDULE' | 'FIX_LIMIT';

export declare const GATE_STEPS: readonly ['CHECK', 'SMOKE', 'COMMIT'];
export declare const GATE_PHASES: Readonly<{
  CHECK: 'SERIAL_CHECK_GATE';
  SMOKE: 'SUPERVISOR_SMOKE';
  COMMIT: 'LOCAL_COMMIT';
  DONE: 'CYCLE_DONE';
  OPEN: 'CIRCUIT_OPEN';
}>;
export declare const MAX_FIX_ROUNDS: 2;

export interface GateLane {
  laneId?: string;
  status: string;
  [key: string]: unknown;
}

export interface GateInput {
  projectId?: string;
  lanes?: readonly (GateLane | string)[];
  laneStatuses?: readonly string[];
  running?: number;
  pendingEffects?: readonly unknown[];
  exclusiveProjectLease?: boolean;
  leaseExclusive?: boolean | string;
  lease?: { exclusiveProject?: boolean; exclusive?: string };
  watchdogPaused?: boolean;
  watchdog?: { enabled?: boolean; pausePending?: boolean };
  commitAuthorized?: boolean;
  changedPaths?: readonly string[];
  authorizedPaths?: readonly string[];
  checkedTree?: string | null;
  fixRounds?: number;
  cycle?: { projectId?: string; commitAuthorized?: boolean; fixRounds?: number };
  metrics?: { running?: number };
  eventLog?: { pendingEffects?: readonly unknown[] };
  git?: { changedPaths?: readonly string[] };
  authorization?: { paths?: readonly string[] };
  readTree?: GateTreeReader;
  [key: string]: unknown;
}

export interface GateStepResult {
  status?: string;
  checkedTree?: string;
  tree?: string;
  commitId?: string;
  id?: string;
  changedPaths?: readonly string[];
  reason?: string;
  reproducible?: boolean;
  [key: string]: unknown;
}

export type GateExecutor = (context: Record<string, unknown>) => GateStepResult | boolean | string | Promise<GateStepResult | boolean | string>;
export type GateTreeReader = (context: { projectId: string; checkedTree: string }) => string | { checkedTree?: string; tree?: string; digest?: string } | Promise<string | { checkedTree?: string; tree?: string; digest?: string }>;

export interface IntegrationGateDeps {
  build?: GateExecutor;
  check?: GateExecutor;
  smoke?: GateExecutor;
  commit?: GateExecutor;
  fix?: GateExecutor;
  tree?: GateTreeReader;
  readTree?: GateTreeReader;
  clock?: () => string | Date;
}

export interface GateResult {
  projectId: string;
  status: GateStatus;
  phase: 'CYCLE_DONE' | 'CIRCUIT_OPEN';
  steps: Record<GateStep, GateStepStatus>;
  checkedTree: string | null;
  commitId: string | null;
  changedPaths: string[];
  authorizedPaths: string[];
  fixRounds: number;
  maxFixRounds: 2;
  preconditions: { passed: boolean; failures: string[] };
  evidence: unknown[];
  discardedEvidence: unknown[];
  reason?: GateReason;
  firstCause?: GateReason;
  outcome?: 'FIX_LIMIT';
  skipReason?: 'UNAUTHORIZED' | 'NO_CHANGES' | string;
  unknownStep?: string;
  drift?: 'TREE_DRIFT';
  unauthorizedPaths?: string[];
  manualResetRequired: boolean;
  lock?: { projectId: string; serialized: true; waited: boolean };
  [key: string]: unknown;
}

export declare class IntegrationGateInputError extends TypeError {}

export declare class IntegrationGate {
  constructor(deps?: IntegrationGateDeps);
  run(input?: GateInput): Promise<GateResult>;
}

export declare function createIntegrationGate(deps?: IntegrationGateDeps): IntegrationGate;
export declare function runIntegrationGate(input: GateInput, deps?: IntegrationGateDeps): Promise<GateResult>;
export declare const executeIntegrationGate: typeof runIntegrationGate;

