// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from "vitest";

const invokeMock = vi.fn().mockResolvedValue(undefined);
vi.mock("@tauri-apps/api/core", () => ({
  invoke: (...args: unknown[]) => invokeMock(...args),
}));

import type { DenContext } from "../core/registry";
import { mountCustomBlock } from "../markdown";
import { cancellersCount, init } from "./index";

const fakeCtx = undefined as unknown as DenContext;

function dispatch(tabId: string, message: unknown): void {
  window.dispatchEvent(new CustomEvent("den:session-message", { detail: { tabId, message } }));
}

/** Retrouve le container de flux du tab (`mountCustomBlock` renvoie le
 * même conteneur de vue pour un `tabId` déjà utilisé — cf. contrat de
 * `src/markdown/index.ts`). */
function tabContainer(tabId: string): Element {
  const probe = mountCustomBlock(tabId, { id: `probe-${tabId}`, kind: "probe", payload: null });
  const container = probe.closest(".den-conversation-tab");
  if (!container) throw new Error("container introuvable");
  return container;
}

describe("interactive/index", () => {
  beforeEach(() => {
    invokeMock.mockClear();
  });

  it("monte une UI de permission sur permission_request et renvoie la décision via sidecar_send", () => {
    init(fakeCtx);
    const tabId = "tab-perm";

    dispatch(tabId, {
      type: "permission_request",
      requestId: "req-1",
      toolName: "Bash",
      input: { command: "ls" },
    });

    const block = tabContainer(tabId).querySelector(".den-permission-block");
    expect(block).not.toBeNull();

    block!.querySelector<HTMLButtonElement>(".den-btn--allow")!.click();

    expect(invokeMock).toHaveBeenCalledWith("sidecar_send", {
      tabId,
      message: JSON.stringify({
        type: "permission_response",
        requestId: "req-1",
        approved: true,
      }),
    });
  });

  it("monte une UI de question sur question_request et renvoie la réponse choisie", () => {
    init(fakeCtx);
    const tabId = "tab-question";

    dispatch(tabId, {
      type: "question_request",
      requestId: "req-2",
      question: "Continuer ?",
      options: ["Oui", "Non"],
    });

    const block = tabContainer(tabId).querySelector(".den-question-block");
    expect(block).not.toBeNull();

    block!.querySelectorAll<HTMLButtonElement>(".den-btn--option")[0].click();

    expect(invokeMock).toHaveBeenCalledWith("sidecar_send", {
      tabId,
      message: JSON.stringify({
        type: "question_response",
        requestId: "req-2",
        answer: "Oui",
      }),
    });
  });

  it("request_cancelled verrouille le bloc : un clic n'émet ni sidecar_send ni den:request-answered (DEN-23)", () => {
    init(fakeCtx);
    const tabId = "tab-cancel";
    const answered = vi.fn();
    window.addEventListener("den:request-answered", answered);

    dispatch(tabId, { type: "permission_request", requestId: "req-c", toolName: "Bash", input: {} });
    dispatch(tabId, { type: "request_cancelled", requestId: "req-c" });

    tabContainer(tabId).querySelector<HTMLButtonElement>(".den-btn--allow")!.click();

    expect(invokeMock).not.toHaveBeenCalled();
    expect(answered).not.toHaveBeenCalled();
    window.removeEventListener("den:request-answered", answered);
  });

  it("purge les verrous : réponse envoyée, conversation_reset et fermeture du tab (DEN-23)", async () => {
    init(fakeCtx);
    const req = (requestId: string) => ({ type: "permission_request", requestId, toolName: "Bash", input: {} });

    dispatch("tab-purge-a", req("a1"));
    expect(cancellersCount("tab-purge-a")).toBe(1);
    tabContainer("tab-purge-a").querySelector<HTMLButtonElement>(".den-btn--allow")!.click();
    await vi.waitFor(() => expect(cancellersCount("tab-purge-a")).toBe(0));

    dispatch("tab-purge-b", req("b1"));
    dispatch("tab-purge-b", req("b2"));
    dispatch("tab-purge-c", req("c1"));
    dispatch("tab-purge-b", { type: "conversation_reset", sessionId: "s", newConversationId: "c" });
    expect(cancellersCount("tab-purge-b")).toBe(0);
    expect(cancellersCount("tab-purge-c")).toBe(1);

    window.dispatchEvent(new CustomEvent("den:session-closed", { detail: { tabId: "tab-purge-c" } }));
    expect(cancellersCount("tab-purge-c")).toBe(0);
  });

  it("done et error non récupérable purgent les verrous et verrouillent les blocs ouverts ; error récupérable non", () => {
    init(fakeCtx);
    const req = (requestId: string) => ({ type: "permission_request", requestId, toolName: "Bash", input: {} });

    dispatch("tab-end-done", req("d1"));
    dispatch("tab-end-done", { type: "done", sessionId: "s" });
    expect(cancellersCount("tab-end-done")).toBe(0);
    tabContainer("tab-end-done").querySelector<HTMLButtonElement>(".den-btn--allow")!.click();

    dispatch("tab-end-err", req("e1"));
    dispatch("tab-end-err", { type: "error", message: "boom" });
    expect(cancellersCount("tab-end-err")).toBe(0);

    dispatch("tab-end-rec", req("r1"));
    dispatch("tab-end-rec", { type: "error", message: "soft", recoverable: true });
    expect(cancellersCount("tab-end-rec")).toBe(1);

    expect(invokeMock).not.toHaveBeenCalled();
  });

  it("le bloc de décision porte l'id/kind attendus (attributs data-* du CustomBlock)", () => {
    init(fakeCtx);
    const tabId = "tab-attrs";

    dispatch(tabId, {
      type: "permission_request",
      requestId: "req-3",
      toolName: "Read",
      input: {},
    });

    const wrapper = tabContainer(tabId).querySelector(".den-custom-block");
    expect(wrapper?.getAttribute("data-block-id")).toBe("req-3");
    expect(wrapper?.getAttribute("data-block-kind")).toBe("permission_request");
  });

  it("ignore un den:session-message sans detail (pas de crash)", () => {
    init(fakeCtx);
    expect(() => window.dispatchEvent(new CustomEvent("den:session-message"))).not.toThrow();
  });

  it("ignore les types de message non pertinents (ex. assistant_delta)", () => {
    init(fakeCtx);
    const tabId = "tab-irrelevant";
    dispatch(tabId, { type: "assistant_delta", id: "m1", text: "salut" });
    expect(tabContainer(tabId).querySelector(".den-decision-block")).toBeNull();
    expect(invokeMock).not.toHaveBeenCalled();
  });
});
