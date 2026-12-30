// État pur du sélecteur de modèle par tab (DEN-64) : `active` ne bouge que sur confirmation du sidecar, jamais d'optimisme.
import type { ModelEntry } from "../types/protocol";
import { normModel } from "../types/modelId";

export interface ModelSelectState {
  /** `null` = liste pas encore reçue (état « Loading… »). */
  models: ModelEntry[] | null;
  /** Modèle effectif confirmé (id canonique ou alias), `null` avant le premier `session_info`. */
  active: string | null;
  /** Choix utilisateur pas encore confirmé. */
  pending: string | null;
  error: string | null;
}

export interface ModelOption {
  value: string;
  label: string;
  disabled: boolean;
}

export const EMPTY_MODEL_STATE: ModelSelectState = {
  models: null,
  active: null,
  pending: null,
  error: null,
};

// Rang du rapprochement : value exacte > value normalisée > resolvedModel exact > resolvedModel normalisé.
function rank(entry: ModelEntry, id: string): number {
  const n = normModel(id);
  if (entry.value === id) return 4;
  if (normModel(entry.value) === n) return 3;
  if (entry.resolvedModel === id) return 2;
  if (entry.resolvedModel !== undefined && normModel(entry.resolvedModel) === n) return 1;
  return 0;
}

/** Un alias (`value`) ou un id canonique (`resolvedModel`) désignent la même entrée (suffixes et casse ignorés). */
export function matches(entry: ModelEntry, id: string): boolean {
  return rank(entry, id) > 0;
}

// Meilleur rang ; à égalité, l'entrée « default » (simple alias) cède la place à l'entrée explicite.
function findEntry(models: ModelEntry[] | null, id: string): ModelEntry | undefined {
  let best: ModelEntry | undefined;
  let bestScore = 0;
  for (const m of models ?? []) {
    const r = rank(m, id);
    if (r === 0) continue;
    const score = r * 2 + (m.value === "default" ? 0 : 1);
    if (score > bestScore) {
      best = m;
      bestScore = score;
    }
  }
  return best;
}

/** La liste REMPLACE la précédente (comme `commands`). */
export function receiveModels(state: ModelSelectState, models: ModelEntry[]): ModelSelectState {
  return { ...state, models };
}

/** Rechoisir le modèle actif n'affiche pas de badge : il n'y a rien à attendre. */
export function choose(state: ModelSelectState, value: string): ModelSelectState {
  const entry = findEntry(state.models, value);
  const activeEntry = state.active === null ? undefined : findEntry(state.models, state.active);
  const isActive =
    state.active !== null &&
    (normModel(value) === normModel(state.active) || (entry !== undefined && entry === activeEntry));
  return { ...state, pending: isActive ? null : value, error: null };
}

/** `session_info.model` et `model_changed` : le modèle réellement actif fait foi, le choix en attente est soldé. */
export function receiveModel(state: ModelSelectState, model: string): ModelSelectState {
  return { ...state, active: model, pending: null, error: null };
}

/** Le routeur ne valide que le type : un `model` absent ou vide est ignoré (état inchangé). */
export function receiveModelMessage(state: ModelSelectState, model: unknown): ModelSelectState {
  return typeof model === "string" && model !== "" ? receiveModel(state, model) : state;
}

export function setModelFailed(state: ModelSelectState, message: string): ModelSelectState {
  return { ...state, pending: null, error: message };
}

/** Valeur à afficher dans le select : toujours le modèle actif, jamais le choix en attente. */
export function selectedValue(state: ModelSelectState): string {
  if (state.active === null) return "";
  const entry = findEntry(state.models, state.active);
  return entry ? entry.value : state.active;
}

export function modelOptions(state: ModelSelectState): ModelOption[] {
  if (state.models === null) return [{ value: "", label: "Loading…", disabled: true }];
  const options: ModelOption[] = state.models.map((m) => ({
    value: m.value,
    label: m.displayName,
    disabled: false,
  }));
  const selected = selectedValue(state);
  if (selected === "") {
    options.unshift({ value: "", label: "Model", disabled: true });
  } else if (!options.some((o) => o.value === selected)) {
    // Modèle effectif hors liste : affiché honnêtement mais non sélectionnable.
    options.unshift({ value: selected, label: selected, disabled: true });
  }
  return options;
}

/** Clé structurelle de ce que le select affiche : inchangée => ne pas reconstruire le DOM (referme le menu ouvert). */
export function modelSelectKey(state: ModelSelectState): string {
  return JSON.stringify([modelOptions(state), selectedValue(state)]);
}
