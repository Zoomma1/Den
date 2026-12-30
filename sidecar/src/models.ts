import type { ModelChanged, ModelEntry, SidecarToUIMessage } from "../../src/types/protocol";
import { normModel } from "../../src/types/modelId";

interface ModelInfoLike {
  value: string;
  resolvedModel?: string;
  displayName: string;
}

// On ne garde que les champs du protocole : la liste vient du SDK, jamais figée dans Den.
export function toModelEntries(list: readonly ModelInfoLike[]): ModelEntry[] {
  return list.map((m) => ({
    value: m.value,
    displayName: m.displayName,
    ...(m.resolvedModel ? { resolvedModel: m.resolvedModel } : {}),
  }));
}

// Succès = silence : l'UI attend le session_info du tour suivant pour confirmer.
export async function applySetModel(
  setModel: (model?: string) => Promise<void>,
  model: string,
  send: (message: SidecarToUIMessage) => void,
  onAccepted?: () => void,
): Promise<void> {
  try {
    // Le SDK revient au défaut avec undefined, pas avec la chaîne "default".
    await setModel(model === "default" ? undefined : model);
    onAccepted?.();
  } catch (err) {
    send({
      type: "error",
      message: err instanceof Error ? err.message : String(err),
      recoverable: true,
      source: "set_model",
    });
  }
}

// `sdk` = notre propre set_model (confirmé au tour suivant) et `agent_id` = sous-agent : ni l'un ni l'autre ne publie.
export function modelChangedFor(input: { source: string; to_model: string; agent_id?: string }): ModelChanged | null {
  return input.source === "sdk" || input.agent_id ? null : { type: "model_changed", model: input.to_model };
}

const norm = normModel;

const isRealModel = (m: string | undefined | null): m is string => !!m && !m.startsWith("<");

// Modèle réellement actif, déduit du hook PostModelSwitch, des assistant du fil principal et de system/init (parfois périmé).
export class ModelTracker {
  private shown: string | null = null;
  // Modèle d'un /model local : survit à l'init périmé du même tour, expire au result.
  private hookModel: string | null = null;
  private assistantModel: string | null = null;
  private planMode = false;
  // set_model accepté, init pas reçu : seul onInit le lève, les assistant du tour en cours sont périmés.
  private awaitingInit = false;

  /** Retourne le modèle à mettre dans session_info (émis à chaque init, il solde le badge). */
  onInit(model: string, permissionMode?: string): string {
    this.planMode = permissionMode === "plan";
    this.awaitingInit = false;
    const chosen = this.hookModel ?? (this.planMode ? this.assistantModel : null) ?? model;
    this.shown = chosen;
    return chosen;
  }

  onHook(to: string): ModelChanged | null {
    this.hookModel = to;
    this.assistantModel = null;
    return this.publish(to);
  }

  onAssistant(model: string | undefined, parentToolUseId: string | null | undefined): ModelChanged | null {
    if (parentToolUseId != null || !isRealModel(model) || this.awaitingInit) return null;
    this.assistantModel = model;
    this.hookModel = null;
    return this.publish(model);
  }

  /** Modèle lu avant le 1er tour : jamais affiché si une source plus récente a déjà parlé. */
  onInitialModel(model: string | undefined | null): ModelChanged | null {
    if (this.shown !== null || this.awaitingInit || !isRealModel(model)) return null;
    return this.publish(model);
  }

  /** Un set_model accepté rend toute mémoire plus ancienne caduque : le prochain init fait foi. */
  onSetModelAccepted(): void {
    this.awaitingInit = true;
    this.hookModel = null;
    this.assistantModel = null;
  }

  onResult(): void {
    this.hookModel = null;
  }

  private publish(model: string): ModelChanged | null {
    if (this.shown !== null && norm(model) === norm(this.shown)) return null;
    this.shown = model;
    return { type: "model_changed", model };
  }
}

/** Rejoue `fn` après chaque délai de `delays` tant qu'elle échoue ; rejette avec la dernière erreur. */
export async function retryWithDelays<T>(
  fn: () => Promise<T>,
  delays: readonly number[],
  wait: (ms: number) => Promise<void>,
): Promise<T> {
  for (let i = 0; ; i++) {
    try {
      return await fn();
    } catch (err) {
      if (i >= delays.length) throw err;
      await wait(delays[i]);
    }
  }
}

// Timer unref : un retry en attente ne doit pas retenir le process.
export const unrefWait = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms).unref());

/** Cache de la liste des modèles : un seul appel SDK réussi, republié au init, retry au démarrage. */
export function createModelsFeed(deps: {
  list: () => Promise<readonly ModelInfoLike[]>;
  send: (message: SidecarToUIMessage) => void;
  delays?: readonly number[];
  wait?: (ms: number) => Promise<void>;
}) {
  let entries: ModelEntry[] | null = null;
  let inFlight = false;
  const publish = () => {
    if (entries) deps.send({ type: "models", models: entries });
  };
  const fetch = () => {
    if (inFlight) return;
    inFlight = true;
    retryWithDelays(deps.list, deps.delays ?? [500, 1500], deps.wait ?? unrefWait)
      .then((list) => {
        const next = toModelEntries(list);
        // Une liste vide n'est pas un cache : onInit doit pouvoir la redemander.
        if (next.length === 0) return;
        entries = next;
        publish();
      })
      .catch(() => {
        // Best-effort : le menu reste en « Loading… », jamais d'erreur visible.
      })
      .finally(() => {
        inFlight = false;
      });
  };
  return {
    fetch,
    /** Au init : republie le cache, ne rappelle le SDK que s'il est vide. */
    onInit: () => (entries ? publish() : fetch()),
  };
}
