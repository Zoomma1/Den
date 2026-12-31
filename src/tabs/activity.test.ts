import { describe, it, expect } from "vitest";
import { EMPTY_ACTIVITY, displayActivity, nextActivity, resolveRequest, startsNewTurn } from "./activity";
import type { SidecarToUIMessage } from "../types/protocol";

const delta = (id: string, text: string) =>
  ({ type: "assistant_delta", id, text }) as SidecarToUIMessage;

const act = (over: Partial<typeof EMPTY_ACTIVITY>) => ({ ...EMPTY_ACTIVITY, ...over });

describe("nextActivity", () => {
  it("concatène les deltas d'un même tour", () => {
    let a = nextActivity(EMPTY_ACTIVITY, delta("t1", "Hello "));
    a = nextActivity(a, delta("t1", "world"));
    expect(a).toEqual(act({ turnId: "t1", text: "Hello world" }));
  });

  it("repart de zéro sur un nouveau tour", () => {
    let a = nextActivity(EMPTY_ACTIVITY, delta("t1", "old"));
    a = nextActivity(a, delta("t2", "new"));
    expect(a).toEqual(act({ turnId: "t2", text: "new" }));
  });

  it("écrase les espaces et garde les 120 derniers caractères", () => {
    const a = nextActivity(EMPTY_ACTIVITY, delta("t1", `a\n\n  b ${"x".repeat(200)}`));
    expect(a.text).toHaveLength(120);
    expect(a.text).toBe("x".repeat(120));
    expect(nextActivity(EMPTY_ACTIVITY, delta("t1", "a\n\n  b")).text).toBe("a b");
  });

  it("error affiche le message, conversation_reset vide", () => {
    const e = nextActivity(EMPTY_ACTIVITY, { type: "error", message: "boom" });
    expect(e.text).toBe("boom");
    expect(e.error).toBe("boom");
    const r = nextActivity(e, {
      type: "conversation_reset",
      sessionId: "s",
      newConversationId: "c",
    });
    expect(r).toEqual(EMPTY_ACTIVITY);
  });

  it("ignore les autres messages", () => {
    const prev = act({ turnId: "t1", text: "x" });
    expect(nextActivity(prev, { type: "done" })).toBe(prev);
  });

  const perm = { type: "permission_request", requestId: "r", toolName: "Bash", input: {} } as const;

  it("borne error et Waiting à 120 caractères", () => {
    expect(nextActivity(EMPTY_ACTIVITY, { type: "error", message: "e".repeat(500) }).text).toHaveLength(120);
    expect(nextActivity(EMPTY_ACTIVITY, { type: "error", message: "e".repeat(500) }).error).toHaveLength(120);
    expect(nextActivity(EMPTY_ACTIVITY, { ...perm, toolName: "T".repeat(500) }).waitingFor).toHaveLength(120);
  });

  const permBase = { type: "permission_request", requestId: "r", input: {} } as const;

  it("permission_request pose waitingFor sans toucher text ni turnId (displayName prioritaire)", () => {
    const prev = act({ turnId: "t1", text: "avant" });
    const a = nextActivity(prev, perm);
    expect(a).toMatchObject({ turnId: "t1", text: "avant", waitingFor: "Bash" });
    expect(nextActivity(prev, { ...permBase, toolName: "Bash", displayName: "Run command" }).waitingFor).toBe("Run command");
  });

  it("question_request pose waitingFor = question sans toucher text", () => {
    const prev = act({ turnId: "t1", text: "avant" });
    expect(nextActivity(prev, { type: "question_request", requestId: "r", question: "?" })).toMatchObject({
      turnId: "t1",
      text: "avant",
      waitingFor: "question",
    });
  });

  it("tool_use / tool_result renvoient prev", () => {
    const prev = nextActivity(act({ turnId: "t1", text: "x" }), perm);
    for (const type of ["tool_use", "tool_result"]) {
      expect(nextActivity(prev, { type } as SidecarToUIMessage)).toBe(prev);
    }
  });

  it("done vide les demandes en attente (le lifecycle les remet à 0)", () => {
    const prev = nextActivity(act({ text: "x" }), perm);
    expect(nextActivity(prev, { type: "done" })).toMatchObject({ text: "x", waitingFor: null, pending: [] });
  });

  it("request_cancelled retire la demande annulée par requestId, garde les autres", () => {
    const p = (requestId: string) =>
      ({ type: "permission_request", requestId, toolName: "Bash", input: {} }) as SidecarToUIMessage;
    let a = nextActivity(nextActivity(EMPTY_ACTIVITY, p("r1")), p("r2"));
    a = nextActivity(a, { type: "request_cancelled", requestId: "r1" });
    expect(a.pending.map((r) => r.requestId)).toEqual(["r2"]);
    const after = nextActivity(a, { type: "request_cancelled", requestId: "r1" });
    expect(after).toBe(a);
    expect(nextActivity(a, { type: "request_cancelled", requestId: "r2" }).waitingFor).toBeNull();
  });

  it("error puis done garde l'erreur", () => {
    const e = nextActivity(EMPTY_ACTIVITY, { type: "error", message: "boom" });
    expect(nextActivity(e, { type: "done" }).text).toBe("boom");
  });

  it("delta après error repart propre côté texte mais garde la raison de l'erreur", () => {
    const e = nextActivity(EMPTY_ACTIVITY, { type: "error", message: "boom" });
    const a = nextActivity(e, delta("t2", "ok"));
    expect(a.text).toBe("ok");
    expect(a.error).toBe("boom");
  });
});

describe("resolveRequest", () => {
  const perm = (requestId: string, toolName: string) =>
    ({ type: "permission_request", requestId, toolName, input: {} }) as SidecarToUIMessage;

  it("après réponse à la dernière, nomme celle qui reste", () => {
    let a = nextActivity(EMPTY_ACTIVITY, perm("r1", "Bash"));
    a = nextActivity(a, perm("r2", "Edit"));
    a = resolveRequest(a, "r2");
    expect(a.waitingFor).toBe("Bash");
  });

  it("répondre à la première laisse la dernière nommée", () => {
    let a = nextActivity(EMPTY_ACTIVITY, perm("r1", "Bash"));
    a = nextActivity(a, perm("r2", "Edit"));
    expect(resolveRequest(a, "r1").waitingFor).toBe("Edit");
  });

  it("dernière réponse : plus rien en attente ; id inconnu ou file vide : prev", () => {
    const a = nextActivity(EMPTY_ACTIVITY, perm("r1", "Bash"));
    expect(resolveRequest(a, "r1").waitingFor).toBeNull();
    expect(resolveRequest(a, "zzz")).toBe(a);
    expect(resolveRequest(EMPTY_ACTIVITY, "r1")).toBe(EMPTY_ACTIVITY);
  });

  it("sans requestId : retire la plus ancienne", () => {
    let a = nextActivity(EMPTY_ACTIVITY, perm("r1", "Bash"));
    a = nextActivity(a, perm("r2", "Edit"));
    expect(resolveRequest(a, undefined).pending.map((r) => r.requestId)).toEqual(["r2"]);
  });
});

describe("displayActivity", () => {
  const perm = (toolName: string) =>
    ({ type: "permission_request", requestId: "r", toolName, input: {} }) as SidecarToUIMessage;

  it("needs_input avec waitingFor : Waiting: X", () => {
    const a = nextActivity(act({ turnId: "t1", text: "avant" }), perm("Bash"));
    expect(displayActivity(a, "needs_input")).toBe("Waiting: Bash");
  });

  it("running après validation : texte précédent", () => {
    const a = nextActivity(act({ turnId: "t1", text: "avant" }), perm("Bash"));
    expect(displayActivity(a, "running")).toBe("avant");
  });

  it("deux permissions : montre la dernière tant que needs_input", () => {
    let a = nextActivity(EMPTY_ACTIVITY, perm("Bash"));
    a = nextActivity(a, perm("Edit"));
    expect(displayActivity(a, "needs_input")).toBe("Waiting: Edit");
  });

  it("needs_input sans waitingFor : texte", () => {
    expect(displayActivity(act({ turnId: "t", text: "x" }), "needs_input")).toBe("x");
  });

  it("statut error : la raison l'emporte sur un delta tardif", () => {
    let a = nextActivity(EMPTY_ACTIVITY, { type: "error", message: "boom" });
    a = nextActivity(a, delta("t2", "ok"));
    expect(displayActivity(a, "error")).toBe("boom");
    expect(displayActivity(a, "running")).toBe("ok");
  });
});

describe("startsNewTurn", () => {
  it("vrai hors running/waiting (idle, error...), faux pour un prompt mis en file", () => {
    expect(startsNewTurn("idle")).toBe(true);
    expect(startsNewTurn("error")).toBe(true);
    expect(startsNewTurn(undefined)).toBe(true);
    expect(startsNewTurn("running")).toBe(false);
    expect(startsNewTurn("waiting")).toBe(false);
  });

  it("l'erreur est effacée par le reset d'un nouveau tour (EMPTY_ACTIVITY)", () => {
    const e = nextActivity(EMPTY_ACTIVITY, { type: "error", message: "boom" });
    expect(e.error).toBe("boom");
    expect(displayActivity(EMPTY_ACTIVITY, "running")).toBe("");
    expect(EMPTY_ACTIVITY.error).toBeNull();
  });
});
