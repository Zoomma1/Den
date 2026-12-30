import { describe, expect, it } from "vitest";
import {
  EMPTY_MODEL_STATE,
  choose,
  matches,
  modelOptions,
  modelSelectKey,
  receiveModel,
  receiveModelMessage,
  receiveModels,
  selectedValue,
  setModelFailed,
} from "./modelSelect";

const sonnet = { value: "sonnet", resolvedModel: "claude-sonnet-x", displayName: "Sonnet" };
const opus = { value: "opus", resolvedModel: "claude-opus-x", displayName: "Opus" };
const loaded = receiveModels(EMPTY_MODEL_STATE, [sonnet, opus]);

describe("matches", () => {
  it("accepte la value ou le resolvedModel, rien d'autre", () => {
    expect(matches(sonnet, "sonnet")).toBe(true);
    expect(matches(sonnet, "claude-sonnet-x")).toBe(true);
    expect(matches(sonnet, "opus")).toBe(false);
  });
});

describe("modelSelect state", () => {
  it("réception de la liste : elle remplace la précédente", () => {
    const next = receiveModels(loaded, [opus]);
    expect(next.models).toEqual([opus]);
  });

  it("choix utilisateur : pending = choix, active inchangé", () => {
    const s = choose(receiveModel(loaded, "claude-sonnet-x"), "opus");
    expect(s.pending).toBe("opus");
    expect(s.active).toBe("claude-sonnet-x");
  });

  it("session_info.model : active mis à jour, pending effacé s'il correspond (alias vs id)", () => {
    const s = receiveModel(choose(receiveModel(loaded, "claude-sonnet-x"), "opus"), "claude-opus-x");
    expect(s.active).toBe("claude-opus-x");
    expect(s.pending).toBeNull();
  });

  it("session_info.model non apparié (ex. sonnet[1m], repli) : pending retiré quand même", () => {
    const s = receiveModel(choose(loaded, "opus"), "claude-sonnet-x[1m]");
    expect(s.pending).toBeNull();
    expect(s.active).toBe("claude-sonnet-x[1m]");
  });

  it("/model tapé (model_changed) avec un pending : badge retiré, active = to_model", () => {
    const s = receiveModel(choose(receiveModel(loaded, "claude-sonnet-x"), "opus"), "haiku");
    expect(s).toMatchObject({ active: "haiku", pending: null });
  });

  it("rechoisir l'actif (alias ou id) : pas de badge", () => {
    const base = receiveModel(loaded, "claude-sonnet-x");
    expect(choose(base, "sonnet").pending).toBeNull();
    expect(choose(base, "claude-sonnet-x").pending).toBeNull();
  });

  it("rechoisir l'actif alors qu'un autre choix est en attente : pending annulé", () => {
    const base = choose(receiveModel(loaded, "claude-sonnet-x"), "opus");
    expect(choose(base, "sonnet").pending).toBeNull();
  });

  it("model_changed : même traitement qu'un session_info", () => {
    const s = receiveModel(choose(loaded, "opus"), "opus");
    expect(s.active).toBe("opus");
    expect(s.pending).toBeNull();
  });

  it("un changement de modèle ne touche pas un état sans pending", () => {
    expect(receiveModel(loaded, "claude-sonnet-x").pending).toBeNull();
  });

  it("erreur de set_model : pending effacé, active inchangé, error posée", () => {
    const s = setModelFailed(choose(receiveModel(loaded, "claude-sonnet-x"), "opus"), "unknown model");
    expect(s).toMatchObject({ pending: null, active: "claude-sonnet-x", error: "unknown model" });
  });

  it("un nouveau choix efface l'erreur précédente", () => {
    expect(choose(setModelFailed(loaded, "x"), "opus").error).toBeNull();
  });
});

describe("rendu des options", () => {
  it("liste pas encore chargée : option Loading… désactivée, sans erreur", () => {
    expect(modelOptions(EMPTY_MODEL_STATE)).toEqual([{ value: "", label: "Loading…", disabled: true }]);
    expect(EMPTY_MODEL_STATE.error).toBeNull();
  });

  it("marque l'actif via matches : le select pointe l'alias de l'id canonique reçu", () => {
    const s = receiveModel(loaded, "claude-sonnet-x");
    expect(selectedValue(s)).toBe("sonnet");
    expect(modelOptions(s).map((o) => o.value)).toEqual(["sonnet", "opus"]);
  });

  it("le select reste sur l'actif tant que pending", () => {
    expect(selectedValue(choose(receiveModel(loaded, "claude-sonnet-x"), "opus"))).toBe("sonnet");
  });

  it("actif hors liste : option désactivée ajoutée en tête", () => {
    const opts = modelOptions(receiveModel(loaded, "claude-legacy"));
    expect(opts[0]).toEqual({ value: "claude-legacy", label: "claude-legacy", disabled: true });
  });

  it("liste chargée mais actif inconnu : placeholder désactivé", () => {
    expect(modelOptions(loaded)[0]).toEqual({ value: "", label: "Model", disabled: true });
  });

  it("N1 : model_changed avant la liste -> Loading… puis actif sélectionné à l'arrivée de la liste", () => {
    const early = receiveModel(EMPTY_MODEL_STATE, "claude-sonnet-x");
    expect(modelOptions(early)).toEqual([{ value: "", label: "Loading…", disabled: true }]);
    const s = receiveModels(early, [sonnet, opus]);
    expect(selectedValue(s)).toBe("sonnet");
    expect(modelOptions(s).map((o) => o.value)).toEqual(["sonnet", "opus"]);
  });

  it("N1 : liste avant model_changed -> même résultat", () => {
    const s = receiveModel(loaded, "claude-sonnet-x");
    expect(selectedValue(s)).toBe("sonnet");
  });
});

describe("F4 : rapprochement normalisé", () => {
  it("[1m] et casse ignorés : l'actif est sélectionné, pas d'option brute", () => {
    const s = receiveModel(loaded, "Claude-Sonnet-X[1m]");
    expect(selectedValue(s)).toBe("sonnet");
    expect(modelOptions(s).every((o) => !o.disabled)).toBe(true);
    expect(matches(sonnet, "claude-sonnet-x[1m]")).toBe(true);
  });

  it("deux entrées avec le même resolvedModel : l'entrée explicite l'emporte sur « default »", () => {
    const def = { value: "default", resolvedModel: "claude-opus-x", displayName: "Default" };
    const s = receiveModels(receiveModel(EMPTY_MODEL_STATE, "claude-opus-x"), [def, opus]);
    expect(selectedValue(s)).toBe("opus");
  });

  it("value exacte prime sur resolvedModel d'une autre entrée", () => {
    const a = { value: "a", resolvedModel: "b", displayName: "A" };
    const b = { value: "b", displayName: "B" };
    expect(selectedValue(receiveModels(receiveModel(EMPTY_MODEL_STATE, "b"), [a, b]))).toBe("b");
  });

  it("re-choix du vrai actif (id à suffixe) : pas de badge", () => {
    const base = receiveModel(loaded, "claude-sonnet-x[1m]");
    expect(choose(base, "sonnet").pending).toBeNull();
    expect(choose(base, "opus").pending).toBe("opus");
  });
});

describe("F2 : message modèle invalide", () => {
  it.each([undefined, null, "", 42])("%s -> état inchangé", (bad) => {
    const base = receiveModel(loaded, "claude-sonnet-x");
    expect(receiveModelMessage(base, bad)).toBe(base);
  });
  it("chaîne valide -> actif mis à jour", () => {
    expect(receiveModelMessage(loaded, "opus").active).toBe("opus");
  });
});

describe("F3 : clé de rendu", () => {
  it("liste structurellement identique -> même clé ; changement de liste ou de sélection -> clé différente", () => {
    const a = receiveModel(loaded, "claude-sonnet-x");
    const same = receiveModels(a, [{ ...sonnet }, { ...opus }]);
    expect(modelSelectKey(same)).toBe(modelSelectKey(a));
    expect(modelSelectKey(receiveModels(a, [sonnet]))).not.toBe(modelSelectKey(a));
    expect(modelSelectKey(receiveModel(a, "claude-opus-x"))).not.toBe(modelSelectKey(a));
  });
  it("un badge pending seul ne change pas la clé", () => {
    const a = receiveModel(loaded, "claude-sonnet-x");
    expect(modelSelectKey(choose(a, "opus"))).toBe(modelSelectKey(a));
  });
});
