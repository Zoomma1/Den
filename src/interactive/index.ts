/**
 * Module `interactive` — surface interactive : décision de permission
 * (`permission_request`, y compris `ExitPlanMode` — un tool comme un
 * autre du point de vue du protocole, donc déjà couvert ici) et réponse à
 * une question (`question_request`, ex. `AskUserQuestion`) du sidecar,
 * affichées inline dans le flux de conversation.
 *
 * Contrat inter-lots : écoute `den:session-message` (émis par le lot
 * `tabs`, cf. src/tabs/index.ts — `detail: { tabId, message }`), monte son
 * UI via `mountCustomBlock` (cf. src/markdown/index.ts, docstring de
 * l'API custom block), et renvoie la décision au sidecar par
 * `invoke("sidecar_send", { tabId, message })` — exactement le canal
 * qu'utilise `tabs` pour les prompts utilisateur (cf. `sendPrompt` dans
 * src/tabs/index.ts).
 *
 * Le rendu et le flux de décision (boutons, désactivation après réponse)
 * vivent dans `blocks.ts`, découplés de `invoke` pour rester testables en
 * isolation (happy-dom, sans mock Tauri) — cf. sa docstring.
 */
import { invoke } from "@tauri-apps/api/core";
import type { DenContext } from "../core/registry";
import {
  isConversationReset,
  isDone,
  isErrorMessage,
  isPermissionRequest,
  isQuestionRequest,
  isRequestCancelled,
  type CustomBlock,
  type PermissionResponse,
  type QuestionResponse,
  type SidecarToUIMessage,
} from "../types/protocol";
import { mountCustomBlock } from "../markdown";
import { renderPermissionBlock, renderQuestionBlock } from "./blocks";
import "./interactive.css";

interface SessionMessageDetail {
  tabId: string;
  message: SidecarToUIMessage;
}

async function sendToSidecar(
  tabId: string,
  response: PermissionResponse | QuestionResponse,
): Promise<void> {
  try {
    await invoke("sidecar_send", { tabId, message: JSON.stringify(response) });
    cancellers.delete(`${tabId}:${response.requestId}`);
    // Le lifecycle (module tabs) décompte les demandes en attente via cet événement.
    window.dispatchEvent(new CustomEvent("den:request-answered", { detail: { tabId, requestId: response.requestId } }));
  } catch (err) {
    console.error(`Den: échec d'envoi de la réponse (tab ${tabId})`, err);
  }
}

/** Verrous des blocs en attente, par `tabId:requestId`, pour les annuler sur `request_cancelled`. */
const cancellers = new Map<string, () => void>();

/** Nombre de verrous encore retenus pour un tab (tests). */
export function cancellersCount(tabId: string): number {
  return [...cancellers.keys()].filter((k) => k.startsWith(`${tabId}:`)).length;
}

/** Verrouille les blocs encore ouverts du tab puis oublie leurs verrous. */
function purgeCancellers(tabId: string): void {
  for (const [key, cancel] of [...cancellers]) {
    if (!key.startsWith(`${tabId}:`)) continue;
    cancellers.delete(key);
    cancel();
  }
}

function onSessionMessage(event: Event): void {
  const detail = (event as CustomEvent<SessionMessageDetail>).detail;
  if (!detail) return;
  const { tabId, message } = detail;

  // Fin de tour ou erreur fatale : plus aucune demande ne peut être honorée, les blocs ouverts ne doivent plus être cliquables.
  if (
    isConversationReset(message) ||
    isDone(message) ||
    (isErrorMessage(message) && message.recoverable !== true)
  ) {
    purgeCancellers(tabId);
    return;
  }

  if (isRequestCancelled(message)) {
    const key = `${tabId}:${message.requestId}`;
    cancellers.get(key)?.();
    cancellers.delete(key);
    return;
  }

  if (isPermissionRequest(message)) {
    const block: CustomBlock = {
      id: message.requestId,
      kind: "permission_request",
      payload: message,
    };
    const content = mountCustomBlock(tabId, block);
    const cancel = renderPermissionBlock(content, message, (response) => {
      void sendToSidecar(tabId, response);
    });
    cancellers.set(`${tabId}:${message.requestId}`, cancel);
    return;
  }

  if (isQuestionRequest(message)) {
    const block: CustomBlock = {
      id: message.requestId,
      kind: "question_request",
      payload: message,
    };
    const content = mountCustomBlock(tabId, block);
    const cancel = renderQuestionBlock(content, message, (response) => {
      void sendToSidecar(tabId, response);
    });
    cancellers.set(`${tabId}:${message.requestId}`, cancel);
    return;
  }
}

export function init(_ctx: DenContext): void {
  window.addEventListener("den:session-message", onSessionMessage);
  window.addEventListener("den:session-closed", (event) => {
    const tabId = (event as CustomEvent<{ tabId?: string }>).detail?.tabId;
    if (tabId) purgeCancellers(tabId);
  });
}
