import type { SidecarToUIMessage } from "../types/protocol";
import type { SessionStatus } from "./status";

export interface Activity {
  turnId: string | null;
  text: string;
  /** Libellé de la demande en attente la plus récente (dérivé de `pending`). */
  waitingFor: string | null;
  /** Demandes (permission/question) non répondues, dans l'ordre d'arrivée. */
  pending: readonly { requestId: string; label: string }[];
  /** Raison de la dernière erreur : survit aux deltas, affichée tant que le statut est error. */
  error: string | null;
}

export const EMPTY_ACTIVITY: Activity = {
  turnId: null,
  text: "",
  waitingFor: null,
  pending: [],
  error: null,
};

const MAX_CHARS = 120;

function tail(text: string): string {
  const flat = text.replace(/\s+/g, " ").trimStart();
  return flat.length > MAX_CHARS ? flat.slice(-MAX_CHARS) : flat;
}

function clip(text: string): string {
  return text.length > MAX_CHARS ? text.slice(0, MAX_CHARS) : text;
}

function withPending(prev: Activity, pending: Activity["pending"]): Activity {
  return { ...prev, pending, waitingFor: pending.at(-1)?.label ?? null };
}

/** Une demande a reçu sa réponse : « Waiting » nomme alors celle qui reste en attente. */
export function resolveRequest(prev: Activity, requestId: string | undefined): Activity {
  if (prev.pending.length === 0) return prev;
  // Sans id (émetteur ancien) : la plus ancienne, les réponses suivant l'ordre d'arrivée.
  const index = requestId === undefined ? 0 : prev.pending.findIndex((r) => r.requestId === requestId);
  if (index === -1) return prev;
  return withPending(prev, prev.pending.filter((_, i) => i !== index));
}

/** Dernière activité lisible d'une session, déduite du flux de messages. */
export function nextActivity(prev: Activity, message: SidecarToUIMessage): Activity {
  switch (message.type) {
    case "assistant_delta": {
      const base = message.id === prev.turnId ? prev.text : "";
      return { ...prev, turnId: message.id, text: tail(base + message.text) };
    }
    // « Waiting » est dérivé au rendu depuis le statut : on ne touche ni à text ni à turnId.
    case "permission_request":
      return withPending(prev, [
        ...prev.pending,
        { requestId: message.requestId, label: clip(message.displayName ?? message.toolName) },
      ]);
    case "question_request":
      return withPending(prev, [...prev.pending, { requestId: message.requestId, label: "question" }]);
    case "request_cancelled":
      return resolveRequest(prev, message.requestId);
    case "error":
      return { ...prev, turnId: null, text: clip(message.message), error: clip(message.message) };
    // Le lifecycle remet pendingRequests à 0 sur `done` : les demandes restantes sont caduques.
    case "done":
      return prev.pending.length === 0 ? prev : withPending(prev, []);
    case "conversation_reset":
      return EMPTY_ACTIVITY;
    default:
      return prev;
  }
}

/** « Waiting » n'est montré que tant que le statut est needs_input : le lifecycle reste seule source de vérité. */
export function displayActivity(activity: Activity, status: SessionStatus | null): string {
  if (status === "error" && activity.error !== null) return activity.error;
  return status === "needs_input" && activity.waitingFor !== null
    ? `Waiting: ${activity.waitingFor}`
    : activity.text;
}

/** Un prompt ouvre un vrai nouveau tour (activité et erreur remises à zéro) sauf s'il est mis en file pendant un tour en cours. */
export function startsNewTurn(previousState: string | undefined): boolean {
  return previousState !== "running" && previousState !== "waiting";
}
