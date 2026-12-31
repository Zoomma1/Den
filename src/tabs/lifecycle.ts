import {
  isCommands,
  isConversationReset,
  isDone,
  isErrorMessage,
  isModeChanged,
  isModelChanged,
  isModels,
  isModClientModuleResult,
  isModCopyRequest,
  isModMessageResult,
  isModClientPressResult,
  isModInvalidate,
  isModPanes,
  isModResult,
  isModStatus,
  isModToast,
  isModTree,
  isModsUnavailable,
  isPermissionRequest,
  isQuestionRequest,
  isRequestCancelled,
  isSessionInfo,
  isSubagentReport,
  isSubagentStep,
  isSubagentUpdate,
  type SidecarToUIMessage,
} from "../types/protocol";

/** États possibles d'un tab (un sidecar par tab, cf. CLAUDE.md racine). */
export type TabLifecycleState =
  | "idle"
  | "running"
  | "waiting"
  | "error"
  | "closed";

/**
 * État complet d'un tab — décision D6 : `pendingTurns` est la SEULE source
 * de vérité sur le nombre de tours en file (aucun compteur ailleurs, cf.
 * ticket). Sondes 05/09 : deux prompts d'affilée produisent deux `done` (le
 * second tour démarre seul après un Stop, sdk.d.ts l.2591 — Stop n'annule
 * pas la file), et `/clear` émet `conversation_reset` PUIS `session_info` +
 * `mode_changed` PUIS un `done` de tour vide. Le compteur absorbe le
 * premier fait (un `done` ne clôt qu'un tour parmi ceux en attente) ; le
 * clamp à 0 dans `Math.max` absorbe le second (le `done` qui suit un reset
 * ne doit jamais faire passer le compteur négatif).
 */
export interface TabLifecycle {
  state: TabLifecycleState;
  pendingTurns: number;
  pendingRequests: number;
  /** Ids des demandes comptées dans `pendingRequests` ; absent quand aucune. Évite qu'une demande répondue puis annulée soit décomptée deux fois. */
  pendingRequestIds?: readonly string[];
}

/** Pose le compteur et les ids en omettant la clé quand la liste est vide (forme historique du lifecycle). */
function withRequests(
  lifecycle: TabLifecycle,
  pendingRequests: number,
  ids: readonly string[],
): TabLifecycle {
  const { pendingRequestIds: _drop, ...rest } = lifecycle;
  return ids.length > 0 ? { ...rest, pendingRequests, pendingRequestIds: ids } : { ...rest, pendingRequests };
}

export const INITIAL_TAB_LIFECYCLE: TabLifecycle = {
  state: "idle",
  pendingTurns: 0,
  pendingRequests: 0,
};

export type TabLifecycleEvent =
  | { kind: "created" }
  | { kind: "prompt_submitted" }
  | { kind: "request_resolved"; requestId?: string }
  | { kind: "sidecar_message"; message: SidecarToUIMessage }
  | { kind: "closed" };

/**
 * Machine à états pure d'un tab.
 *
 * - `closed` est terminal : aucun événement ne le fait sortir de cet état
 *   (le tab est démonté côté DOM par l'appelant, cf. `index.ts`).
 * - `error` est sticky face à `done`/`conversation_reset` : un tour qui se
 *   termine normalement après un crash sidecar ne doit pas effacer l'état
 *   d'erreur affiché à l'utilisateur (Done visé : "kill du sidecar d'un tab
 *   -> le tab touché affiche l'erreur, les autres continuent"). Une erreur
 *   `recoverable` (tour en échec, quota…) ne change rien à l'état : le sidecar
 *   est vivant, le `done` qui suit clôt le tour et le tab reste utilisable.
 * - `waiting` : un `permission_request`/`question_request` reçu pendant un
 *   tour en cours (`running` ou déjà `waiting`) fait basculer le tab en
 *   attente de réponse utilisateur et incrémente `pendingRequests`. Un
 *   message de progression ne repasse le tab en `running` que si ce compteur
 *   est à 0 (outils parallèles déjà autorisés) ; `request_resolved` le
 *   décrémente, `done`/`error` non récupérable/`conversation_reset` le remettent à 0.
 */
const isModPushedMessage = (message: SidecarToUIMessage): boolean =>
  isModStatus(message) ||
  isModToast(message) ||
  isModPanes(message) ||
  isModInvalidate(message) ||
  isModTree(message) ||
  isModResult(message) ||
  isModCopyRequest(message) ||
  isModClientModuleResult(message) ||
  isModMessageResult(message) ||
  isModClientPressResult(message) ||
  isModsUnavailable(message);

export function reduceTabLifecycle(
  lifecycle: TabLifecycle,
  event: TabLifecycleEvent,
): TabLifecycle {
  if (lifecycle.state === "closed") return lifecycle;

  switch (event.kind) {
    case "created":
      return { ...INITIAL_TAB_LIFECYCLE };
    case "prompt_submitted":
      if (lifecycle.state === "error") return lifecycle;
      return { ...lifecycle, state: "running", pendingTurns: lifecycle.pendingTurns + 1 };
    case "request_resolved": {
      // Décrémente même hors "waiting" : un prompt de suivi peut avoir repassé le tab en running avec des demandes encore en file.
      const ids = lifecycle.pendingRequestIds ?? [];
      let remaining = ids;
      if (event.requestId !== undefined) {
        // Id inconnu = déjà décomptée (réponse puis annulation) ou jamais comptée : rien à décrémenter.
        if (!ids.includes(event.requestId)) return lifecycle;
        remaining = ids.filter((id) => id !== event.requestId);
      } else {
        // Sans id (émetteur ancien) : repli sur la plus ancienne, comme `resolveRequest`.
        remaining = ids.slice(1);
      }
      const pendingRequests = Math.max(0, lifecycle.pendingRequests - 1);
      const state =
        lifecycle.state === "waiting" && pendingRequests === 0 ? "running" : lifecycle.state;
      return { ...withRequests(lifecycle, pendingRequests, remaining), state };
    }
    case "sidecar_message":
      return reduceSidecarMessage(lifecycle, event.message);
    case "closed":
      return { ...lifecycle, state: "closed" };
  }
}

function reduceSidecarMessage(
  lifecycle: TabLifecycle,
  message: SidecarToUIMessage,
): TabLifecycle {
  if (isErrorMessage(message)) {
    // Le sidecar vit encore : un tour en échec (quota, 529…) est clos par le `done` qui suit, pas ici.
    if (message.recoverable === true) return lifecycle;
    return { state: "error", pendingTurns: 0, pendingRequests: 0 };
  }

  if (isDone(message)) {
    // Un `done` ne clôt qu'un seul tour parmi ceux en file (cf. docstring).
    const pendingTurns = Math.max(0, lifecycle.pendingTurns - 1);
    const state: TabLifecycleState =
      lifecycle.state === "error" ? "error" : pendingTurns > 0 ? "running" : "idle";
    return { state, pendingTurns, pendingRequests: 0 };
  }

  if (isConversationReset(message)) {
    const state: TabLifecycleState = lifecycle.state === "error" ? "error" : "idle";
    return { state, pendingTurns: 0, pendingRequests: 0 };
  }

  if (isRequestCancelled(message)) {
    // Même règle qu'un clic UI : une demande abandonnée par le SDK ne sera jamais répondue.
    return reduceTabLifecycle(lifecycle, { kind: "request_resolved", requestId: message.requestId });
  }

  if (isPermissionRequest(message) || isQuestionRequest(message)) {
    if (lifecycle.state === "running" || lifecycle.state === "waiting") {
      return {
        ...withRequests(lifecycle, lifecycle.pendingRequests + 1, [
          ...(lifecycle.pendingRequestIds ?? []),
          message.requestId,
        ]),
        state: "waiting",
      };
    }
    return lifecycle;
  }

  // Tout autre message de PROGRESSION du tour (assistant_delta, tool_use,
  // tool_result...) reçu pendant l'attente d'une réponse utilisateur
  // signifie que le sidecar a repris. `session_info` et `mode_changed` sont
  // exclus : le CLI ré-émet un `init` (donc ces deux messages) en DÉBUT de
  // tour, et un changement de mode fait par l'utilisateur pendant l'attente
  // (sélecteur, cf. index.ts) répond `mode_changed` sans que le tool call
  // bloqué ait avancé — review 07/09.
  // `commands` est exclu aussi : poussé hors tour, il ne prouve pas que le tool call a avancé.
  // Idem pour les messages `mod_*` : statut, toast, panes et réponses de rendu arrivent hors progression du tour.
  if (
    lifecycle.state === "waiting" &&
    lifecycle.pendingRequests === 0 &&
    !isSessionInfo(message) &&
    !isModeChanged(message) &&
    !isCommands(message) &&
    // Poussés hors progression du tour, comme `commands`.
    !isModels(message) &&
    !isModelChanged(message) &&
    // Un sous-agent en arrière-plan pousse ses updates hors progression du tour.
    !isSubagentUpdate(message) &&
    !isSubagentReport(message) &&
    !isSubagentStep(message) &&
    !isModPushedMessage(message)
  ) {
    return { ...lifecycle, state: "running" };
  }

  return lifecycle;
}
