// 按依赖顺序加载本地脚本模块，并立即回收临时全局命名空间。
import './catalog.mjs';
import './import.mjs';
import './wizard.mjs';
import './store.mjs';

const WORKBENCH_NS = Symbol.for('t3.workbench.v1');
const api = globalThis[WORKBENCH_NS];
if (!api) {
  throw new Error('工作台模块初始化失败');
}
delete globalThis[WORKBENCH_NS];

export const {
  freeze,
  BUILTIN_TEMPLATES,
  builtins,
  roles,
  limits,
  ref,
  same,
  strings,
  unique,
  modelNodes,
  lanes,
  gateNames,
  allowedTypes,
  copyBlueprint,
  buildBlueprint,
  card,
  gaps,
  scrub,
  previewImport,
  permissionChanges,
  checkBlueprint,
  maxBytes,
  makeDraft,
  editDraft,
  validateDraft,
  draftPreview,
  steps,
  createStore,
  selectWorkbench,
  currentProject,
  currentDraft,
  selected,
  visible,
  visiblePresets,
  sections,
} = api;
