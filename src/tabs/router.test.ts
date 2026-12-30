import { describe, expect, it } from "vitest";
import { TabRouter } from "./router";

describe("TabRouter", () => {
  it("route un message complet vers le bon tabId", () => {
    const router = new TabRouter();
    router.registerTab("tab-a");
    const routed = router.handleChunk("tab-a", '{"type":"done"}\n');
    expect(routed).toEqual([{ tabId: "tab-a", message: { type: "done" } }]);
  });

  it("isole les buffers partiels de deux tabs distincts", () => {
    const router = new TabRouter();
    router.registerTab("tab-a");
    router.registerTab("tab-b");

    // Reliquat partiel sur tab-a, ne doit jamais se combiner avec tab-b.
    expect(router.handleChunk("tab-a", '{"type":"done"')).toEqual([]);
    expect(
      router.handleChunk("tab-b", '{"type":"assistant_delta","id":"1","text":"hi"}\n'),
    ).toEqual([
      {
        tabId: "tab-b",
        message: { type: "assistant_delta", id: "1", text: "hi" },
      },
    ]);
    // Le reliquat de tab-a est toujours là, intact.
    expect(router.handleChunk("tab-a", "}\n")).toEqual([
      { tabId: "tab-a", message: { type: "done" } },
    ]);
  });

  it("ignore silencieusement une ligne JSON invalide sans affecter les suivantes", () => {
    const router = new TabRouter();
    router.registerTab("tab-a");
    const routed = router.handleChunk(
      "tab-a",
      'ceci n\'est pas du JSON\n{"type":"done"}\n',
    );
    expect(routed).toEqual([{ tabId: "tab-a", message: { type: "done" } }]);
  });

  it("ignore une ligne JSON valide mais hors protocole", () => {
    const router = new TabRouter();
    router.registerTab("tab-a");
    const routed = router.handleChunk("tab-a", '{"type":"not_a_den_message"}\n');
    expect(routed).toEqual([]);
  });

  it("un tabId non enregistré ne produit rien et ne jette pas", () => {
    const router = new TabRouter();
    expect(() => router.handleChunk("ghost", '{"type":"done"}\n')).not.toThrow();
    expect(router.handleChunk("ghost", '{"type":"done"}\n')).toEqual([]);
  });

  it("met à jour l'état du tab à error après un message error, et closeTab l'efface", () => {
    const router = new TabRouter();
    router.registerTab("tab-a");
    expect(router.getState("tab-a")).toBe("idle");
    router.handleChunk("tab-a", '{"type":"error","message":"boom"}\n');
    expect(router.getState("tab-a")).toBe("error");
    router.closeTab("tab-a");
    expect(router.getState("tab-a")).toBeUndefined();
  });

  it("markPromptSubmitted fait passer un tab idle à running", () => {
    const router = new TabRouter();
    router.registerTab("tab-a");
    router.markPromptSubmitted("tab-a");
    expect(router.getState("tab-a")).toBe("running");
  });

  it("route une ligne mode_changed valide (guard isModeChanged, cf. DEN-03)", () => {
    const router = new TabRouter();
    router.registerTab("tab-a");
    const routed = router.handleChunk("tab-a", '{"type":"mode_changed","mode":"plan"}\n');
    expect(routed).toEqual([
      { tabId: "tab-a", message: { type: "mode_changed", mode: "plan" } },
    ]);
  });

  it("route models et model_changed sans changer l'état du tab (DEN-64)", () => {
    const router = new TabRouter();
    router.registerTab("tab-a");
    const routed = router.handleChunk(
      "tab-a",
      '{"type":"models","models":[{"value":"sonnet","displayName":"Sonnet"}]}\n{"type":"model_changed","model":"m"}\n',
    );
    expect(routed.map((r) => r.message.type)).toEqual(["models", "model_changed"]);
    expect(router.getState("tab-a")).toBe("idle");
  });

  it("route une ligne commands valide (guard isCommands, cf. DEN-12)", () => {
    const router = new TabRouter();
    router.registerTab("tab-a");
    const routed = router.handleChunk(
      "tab-a",
      '{"type":"commands","commands":[{"name":"commit","description":"Commit guidé"}]}\n',
    );
    expect(routed).toEqual([
      {
        tabId: "tab-a",
        message: { type: "commands", commands: [{ name: "commit", description: "Commit guidé" }] },
      },
    ]);
  });

  it("route une ligne conversation_reset valide (guard isConversationReset, cf. DEN-10)", () => {
    const router = new TabRouter();
    router.registerTab("tab-a");
    const routed = router.handleChunk(
      "tab-a",
      '{"type":"conversation_reset","sessionId":"s1","newConversationId":"c2"}\n',
    );
    expect(routed).toEqual([
      {
        tabId: "tab-a",
        message: { type: "conversation_reset", sessionId: "s1", newConversationId: "c2" },
      },
    ]);
  });

  it("deux markPromptSubmitted puis un done -> running (un tour reste en file, cf. lifecycle DEN-10)", () => {
    const router = new TabRouter();
    router.registerTab("tab-a");
    router.markPromptSubmitted("tab-a");
    router.markPromptSubmitted("tab-a");
    router.handleChunk("tab-a", '{"type":"done"}\n');
    expect(router.getState("tab-a")).toBe("running");
  });

  it("un permission_request valide fait passer le tab à waiting", () => {
    const router = new TabRouter();
    router.registerTab("tab-a");
    router.markPromptSubmitted("tab-a");
    router.handleChunk(
      "tab-a",
      '{"type":"permission_request","requestId":"r1","toolName":"Bash","input":{}}\n',
    );
    expect(router.getState("tab-a")).toBe("waiting");
  });

  it("markRequestResolved : waiting (1 demande) -> running, ignoré hors waiting", () => {
    const router = new TabRouter();
    router.registerTab("tab-a");
    router.markPromptSubmitted("tab-a");
    router.markRequestResolved("tab-a");
    expect(router.getState("tab-a")).toBe("running");
    router.handleChunk(
      "tab-a",
      '{"type":"permission_request","requestId":"r1","toolName":"Bash","input":{}}\n',
    );
    router.markRequestResolved("tab-a");
    expect(router.getState("tab-a")).toBe("running");
    router.markRequestResolved("unknown");
  });

  it("markRequestResolved : 2 demandes en attente -> palier waiting entre les deux résolutions", () => {
    const router = new TabRouter();
    router.registerTab("tab-a");
    router.markPromptSubmitted("tab-a");
    const perm = (id: string) =>
      `{"type":"permission_request","requestId":"${id}","toolName":"Bash","input":{}}\n`;
    router.handleChunk("tab-a", perm("r1"));
    router.handleChunk("tab-a", perm("r2"));
    router.markRequestResolved("tab-a");
    expect(router.getState("tab-a")).toBe("waiting");
    router.markRequestResolved("tab-a");
    expect(router.getState("tab-a")).toBe("running");
  });

  it.each([
    '{"type":"subagent_update","taskId":"k1","toolUseId":"toolu_1","status":"running"}',
    '{"type":"subagent_report","toolUseId":"toolu_1","text":"rapport"}',
    '{"type":"subagent_step","parentToolUseId":"toolu_1","kind":"text","text":"étape","truncated":false}',
  ])("route le message sous-agent : %s", (line) => {
    const router = new TabRouter();
    router.registerTab("tab-a");
    expect(router.handleChunk("tab-a", line + "\n")).toEqual([
      { tabId: "tab-a", message: JSON.parse(line) },
    ]);
  });

  it("rejette un type voisin de subagent_update inconnu", () => {
    const router = new TabRouter();
    router.registerTab("tab-a");
    expect(
      router.handleChunk("tab-a", '{"type":"subagent_updated","taskId":"k1"}\n'),
    ).toEqual([]);
  });

  it.each([
    '{"type":"mod_status","plugin":"p","text":"ok"}',
    '{"type":"mod_toast","plugin":"p","text":"hi","timeoutMs":3000}',
    '{"type":"mod_panes","panes":[],"shownId":null,"focusedId":null}',
    '{"type":"mod_invalidate","instances":[{"component":"Pane","instanceId":"a"}]}',
    '{"type":"mod_tree","requestId":"q1","tree":null,"hooked":false,"rewritten":false}',
    '{"type":"mod_result","requestId":"q2","handled":true}',
    '{"type":"mods_unavailable","reason":"x"}',
    '{"type":"mod_copy_request","requestId":"c1","text":"t"}',
    '{"type":"mod_client_module_result","requestId":"m1","ok":true}',
    '{"type":"mod_message_result","requestId":"m3","handled":true}',
    '{"type":"mod_client_press_result","requestId":"m2","handled":true}',
  ])("ne jette pas le message mods : %s", (line) => {
    const router = new TabRouter();
    router.registerTab("tab-a");
    const routed = router.handleChunk("tab-a", line + "\n");
    expect(routed).toEqual([{ tabId: "tab-a", message: JSON.parse(line) }]);
  });

  it.each([
    '{"type":"mod_pane_action","requestId":"q","action":"show","id":"a"}',
    '{"type":"mod_copy_result","requestId":"c1","copied":true}',
  ])("jette un message mod UI->sidecar reçu côté sidecar->UI : %s", (line) => {
    const router = new TabRouter();
    router.registerTab("tab-a");
    expect(router.handleChunk("tab-a", line + "\n")).toEqual([]);
  });

  it("jette un mod_client_press reçu côté sidecar->UI", () => {
    const router = new TabRouter();
    router.registerTab("tab-a");
    const line =
      '{"type":"mod_client_press","requestId":"q","address":{"plugin":"p","component":"Pane","instanceId":"i","client":"k","module":"m"},"element":"b","event":{"type":"press"}}\n';
    expect(router.handleChunk("tab-a", line)).toEqual([]);
  });

  it("laisse passer un command_output (liste positive)", () => {
    const router = new TabRouter();
    router.registerTab("tab-a");
    const line = '{"type":"command_output","id":"c1","command":"cost","args":"","text":"ok"}';
    expect(router.handleChunk("tab-a", `${line}\n`)).toEqual([
      { tabId: "tab-a", message: JSON.parse(line) },
    ]);
  });

  it("jette un message mod UI->sidecar reçu côté sidecar->UI", () => {
    const router = new TabRouter();
    router.registerTab("tab-a");
    expect(
      router.handleChunk("tab-a", '{"type":"mod_press","requestId":"q","plugin":"p","handle":1}\n'),
    ).toEqual([]);
  });
});
