import { describe, expect, it, vi } from "vitest";
import { applySetModel, createModelsFeed, ModelTracker, modelChangedFor, retryWithDelays, toModelEntries } from "./models";
import type { SidecarToUIMessage } from "../../src/types/protocol";

describe("toModelEntries", () => {
  it("ne garde que value, displayName et resolvedModel", () => {
    const out = toModelEntries([
      { value: "sonnet", displayName: "Sonnet", resolvedModel: "claude-sonnet-x", description: "d" } as never,
      { value: "default", displayName: "Default" },
    ]);
    expect(out).toEqual([
      { value: "sonnet", displayName: "Sonnet", resolvedModel: "claude-sonnet-x" },
      { value: "default", displayName: "Default" },
    ]);
  });
});

describe("applySetModel", () => {
  it("setModel rejeté -> erreur recoverable, pas de model_changed", async () => {
    const sent: SidecarToUIMessage[] = [];
    await applySetModel(() => Promise.reject(new Error("unknown model")), "nope", (m) => sent.push(m));
    expect(sent).toEqual([{ type: "error", message: "unknown model", recoverable: true, source: "set_model" }]);
  });

  it("setModel accepté -> rien n'est émis (confirmation au prochain session_info)", async () => {
    const sent: SidecarToUIMessage[] = [];
    let got: string | undefined = "";
    await applySetModel(async (m) => { got = m; }, "opus", (m) => sent.push(m));
    expect(got).toBe("opus");
    expect(sent).toEqual([]);
  });
});

describe("modelChangedFor", () => {
  it("source sdk -> ignoré", () => {
    expect(modelChangedFor({ source: "sdk", to_model: "m" })).toBeNull();
  });
  it("agent_id présent (sous-agent) -> ignoré", () => {
    expect(modelChangedFor({ source: "auto", to_model: "m", agent_id: "a1" })).toBeNull();
  });
  it.each(["command", "picker", "auto", "resume"])("source %s -> model_changed", (source) => {
    expect(modelChangedFor({ source, to_model: "m" })).toEqual({ type: "model_changed", model: "m" });
  });
});

const SONNET = "claude-sonnet-5-5";
const HAIKU = "claude-haiku-5-5";
const OPUS = "claude-opus-5-5";
const mc = (model: string) => ({ type: "model_changed", model });

describe("applySetModel default (F1)", () => {
  it('"default" -> setModel(undefined), jamais la chaîne "default"', async () => {
    const calls: Array<string | undefined> = [];
    await applySetModel(async (m) => { calls.push(m); }, "default", () => {});
    await applySetModel(async (m) => { calls.push(m); }, "opus", () => {});
    expect(calls).toEqual([undefined, "opus"]);
  });
});

describe("retryWithDelays (F6)", () => {
  it("réessaie avec les délais puis réussit", async () => {
    const waits: number[] = [];
    const fn = vi.fn().mockRejectedValueOnce(new Error("x")).mockRejectedValueOnce(new Error("y")).mockResolvedValue("ok");
    await expect(retryWithDelays(fn, [500, 1500], async (ms) => { waits.push(ms); })).resolves.toBe("ok");
    expect(waits).toEqual([500, 1500]);
    expect(fn).toHaveBeenCalledTimes(3);
  });
  it("3 tentatives max puis rejette", async () => {
    const fn = vi.fn().mockRejectedValue(new Error("down"));
    await expect(retryWithDelays(fn, [1, 2], async () => {})).rejects.toThrow("down");
    expect(fn).toHaveBeenCalledTimes(3);
  });
});

describe("createModelsFeed (F3, F6)", () => {
  const flush = () => new Promise((r) => setTimeout(r, 0));
  const list = [{ value: "sonnet", displayName: "Sonnet" }];

  it("échec initial puis succès au retry -> la liste est publiée, sans erreur", async () => {
    const sent: SidecarToUIMessage[] = [];
    const fn = vi.fn().mockRejectedValueOnce(new Error("not ready")).mockResolvedValue(list);
    createModelsFeed({ list: fn, send: (m) => sent.push(m), wait: async () => {} }).fetch();
    await flush();
    expect(sent).toEqual([{ type: "models", models: [{ value: "sonnet", displayName: "Sonnet" }] }]);
  });

  it("échec total -> silence", async () => {
    const sent: SidecarToUIMessage[] = [];
    createModelsFeed({ list: () => Promise.reject(new Error("x")), send: (m) => sent.push(m), wait: async () => {} }).fetch();
    await flush();
    expect(sent).toEqual([]);
  });

  it("onInit avec cache : republie sans rappeler le SDK", async () => {
    const sent: SidecarToUIMessage[] = [];
    const fn = vi.fn().mockResolvedValue(list);
    const feed = createModelsFeed({ list: fn, send: (m) => sent.push(m), wait: async () => {} });
    feed.fetch();
    await flush();
    feed.onInit();
    expect(fn).toHaveBeenCalledTimes(1);
    expect(sent).toHaveLength(2);
  });

  it("liste vide -> pas de cache ni de publication, onInit redemande au SDK", async () => {
    const sent: SidecarToUIMessage[] = [];
    const fn = vi.fn().mockResolvedValueOnce([]).mockResolvedValue(list);
    const feed = createModelsFeed({ list: fn, send: (m) => sent.push(m), wait: async () => {} });
    feed.fetch();
    await flush();
    expect(sent).toEqual([]);
    feed.onInit();
    await flush();
    expect(fn).toHaveBeenCalledTimes(2);
    expect(sent).toEqual([{ type: "models", models: [{ value: "sonnet", displayName: "Sonnet" }] }]);
  });

  it("onInit sans cache : retente le SDK (filet), sans doublon pendant un fetch en cours", async () => {
    const fn = vi.fn().mockRejectedValue(new Error("x"));
    const feed = createModelsFeed({ list: fn, send: () => {}, delays: [], wait: async () => {} });
    feed.fetch();
    feed.onInit();
    await flush();
    expect(fn).toHaveBeenCalledTimes(1);
    feed.onInit();
    await flush();
    expect(fn).toHaveBeenCalledTimes(2);
  });
});

describe("applySetModel onAccepted", () => {
  it("appelé après succès, jamais après rejet", async () => {
    let calls = 0;
    await applySetModel(async () => {}, "opus", () => {}, () => calls++);
    await applySetModel(() => Promise.reject(new Error("x")), "nope", () => {}, () => calls++);
    expect(calls).toBe(1);
  });
});

describe("ModelTracker", () => {
  it("I1 : /model haiku local, hook puis init périmé puis result -> haiku tient, puis init suivant", () => {
    const t = new ModelTracker();
    expect(t.onInit(SONNET, "default")).toBe(SONNET);
    t.onAssistant(SONNET, null);
    t.onResult();
    // tour `/model haiku` : hook -> init(ancien) -> result, aucun assistant réel
    expect(t.onHook(HAIKU)).toEqual(mc(HAIKU));
    expect(t.onInit(SONNET, "default")).toBe(HAIKU);
    expect(t.onAssistant("<synthetic>", null)).toBeNull();
    t.onResult();
    expect(t.onInit(HAIKU, "default")).toBe(HAIKU);
  });

  it("I1 : la mémoire du hook expire au result (un init ultérieur redevient la source)", () => {
    const t = new ModelTracker();
    t.onInit(SONNET, "default");
    t.onHook(HAIKU);
    t.onResult();
    expect(t.onInit(SONNET, "default")).toBe(SONNET);
  });

  it("I2 : set_model accepté -> l'init suivant l'emporte sur une mémoire assistant ancienne (plan mode)", () => {
    const t = new ModelTracker();
    t.onInit(SONNET, "plan");
    t.onAssistant(OPUS, null);
    t.onResult();
    t.onSetModelAccepted();
    expect(t.onInit(HAIKU, "plan")).toBe(HAIKU);
    expect(t.onAssistant(HAIKU, null)).toBeNull();
  });

  it("I2 : set_model accepté -> mémoire de hook ancienne ne l'emporte pas", () => {
    const t = new ModelTracker();
    t.onInit(SONNET, "default");
    t.onHook(HAIKU);
    t.onSetModelAccepted();
    expect(t.onInit(OPUS, "default")).toBe(OPUS);
  });

  it("I2/F5 : set_model accepté -> aucun publish avant l'init ; ensuite l'assistant du nouveau modèle ne change rien", () => {
    const t = new ModelTracker();
    t.onInit(SONNET, "default");
    t.onAssistant(SONNET, null);
    t.onSetModelAccepted();
    // un assistant périmé du tour en vol ne doit pas effacer le badge « next turn »
    expect(t.onAssistant(OPUS, null)).toBeNull();
    expect(t.onAssistant(SONNET, null)).toBeNull();
    expect(t.onInit(HAIKU, "default")).toBe(HAIKU);
    expect(t.onAssistant(HAIKU, null)).toBeNull();
    expect(t.onAssistant(OPUS, null)).toEqual(mc(OPUS));
  });

  it("I3 : opusplan, init Sonnet périmé en plan mode -> le menu reste sur Opus sans clignoter", () => {
    const t = new ModelTracker();
    expect(t.onInit(SONNET, "plan")).toBe(SONNET); // 1er tour : rien d'autre à croire
    expect(t.onAssistant(OPUS, null)).toEqual(mc(OPUS));
    t.onResult();
    expect(t.onInit(SONNET, "plan")).toBe(OPUS); // tour 2 : pas de retour à Sonnet
    expect(t.onAssistant(OPUS, null)).toBeNull();
    t.onResult();
    // sortie du plan mode : l'init Sonnet redevient la vérité
    expect(t.onInit(SONNET, "default")).toBe(SONNET);
    expect(t.onAssistant(SONNET, null)).toBeNull();
  });

  it("I3 : passage en plan mode en cours de tour -> model_changed vers Opus", () => {
    const t = new ModelTracker();
    t.onInit(SONNET, "default");
    expect(t.onAssistant(SONNET, null)).toBeNull();
    expect(t.onAssistant(OPUS, null)).toEqual(mc(OPUS));
  });

  it("I4 : sous-agent et modèle synthétique ne changent jamais le modèle", () => {
    const t = new ModelTracker();
    t.onInit(SONNET, "default");
    expect(t.onAssistant(HAIKU, "toolu_1")).toBeNull();
    expect(t.onAssistant("<synthetic>", null)).toBeNull();
    expect(t.onAssistant(undefined, null)).toBeNull();
    t.onResult();
    expect(t.onInit(SONNET, "plan")).toBe(SONNET);
  });

  it("I4 : pas de model_changed si le modèle n'a pas changé", () => {
    const t = new ModelTracker();
    t.onInit(SONNET, "default");
    expect(t.onAssistant(SONNET, null)).toBeNull();
    expect(t.onHook(SONNET)).toBeNull();
  });

  it("I2 : set_model accepté PENDANT un tour plan -> l'assistant périmé ne réarme pas la priorité", () => {
    const t = new ModelTracker();
    t.onInit(SONNET, "plan");
    expect(t.onAssistant(OPUS, null)).toEqual(mc(OPUS));
    t.onSetModelAccepted();
    expect(t.onAssistant(OPUS, null)).toBeNull(); // menu inchangé, pas de HAIKU prématuré
    t.onResult();
    expect(t.onInit(HAIKU, "plan")).toBe(HAIKU);
    expect(t.onAssistant(HAIKU, null)).toBeNull();
  });

  it("MINEUR 3 : init [1m] puis assistant sans suffixe -> aucun model_changed", () => {
    const t = new ModelTracker();
    expect(t.onInit("claude-sonnet-5-5[1m]", "default")).toBe("claude-sonnet-5-5[1m]");
    expect(t.onAssistant("claude-sonnet-5-5", null)).toBeNull();
    expect(t.onHook("Claude-Sonnet-5-5")).toBeNull();
    expect(t.onAssistant(HAIKU, null)).toEqual(mc(HAIKU));
  });

  it("N1 : modèle initial avant tout init -> model_changed, puis l'init identique ne change rien", () => {
    const t = new ModelTracker();
    expect(t.onInitialModel(SONNET)).toEqual(mc(SONNET));
    expect(t.onInitialModel(SONNET)).toBeNull();
    expect(t.onInit(SONNET, "default")).toBe(SONNET);
    expect(t.onAssistant(SONNET, null)).toBeNull();
  });

  it("N1 : modèle initial en retard ignoré après init, hook, assistant ou set_model", () => {
    const a = new ModelTracker();
    a.onInit(HAIKU, "default");
    expect(a.onInitialModel(SONNET)).toBeNull();
    const b = new ModelTracker();
    b.onHook(HAIKU);
    expect(b.onInitialModel(SONNET)).toBeNull();
    const c = new ModelTracker();
    c.onAssistant(OPUS, null);
    expect(c.onInitialModel(SONNET)).toBeNull();
    const d = new ModelTracker();
    d.onSetModelAccepted();
    expect(d.onInitialModel(SONNET)).toBeNull();
    expect(d.onInit(HAIKU, "default")).toBe(HAIKU);
  });

  it("N1 : modèle initial absent ou synthétique -> silence ; l'init affiche ensuite normalement", () => {
    const t = new ModelTracker();
    expect(t.onInitialModel(undefined)).toBeNull();
    expect(t.onInitialModel("<synthetic>")).toBeNull();
    expect(t.onInit(SONNET, "default")).toBe(SONNET);
  });

  it("N1 : initial périmé par un /model du même tour -> le hook gagne", () => {
    const t = new ModelTracker();
    expect(t.onInitialModel(SONNET)).toEqual(mc(SONNET));
    expect(t.onHook(HAIKU)).toEqual(mc(HAIKU));
    expect(t.onInit(SONNET, "default")).toBe(HAIKU);
  });
});
