import { describe, expect, it } from "vitest";
import { claudeLaunchPlan, MIN_CLAUDE_VERSION, resolveClaudeBinary, scrubApiKey, type ResolveDeps } from "./claudeBinary";

function deps(files: string[], versionOut: string | Error): ResolveDeps {
  return {
    exists: async (p) => files.includes(p),
    exec: async () => {
      if (versionOut instanceof Error) throw versionOut;
      return versionOut;
    },
  };
}

describe("resolveClaudeBinary", () => {
  it("prend DEN_CLAUDE_PATH en priorité", async () => {
    const r = await resolveClaudeBinary(
      { DEN_CLAUDE_PATH: "/x/claude", PATH: "/bin" },
      deps(["/x/claude", "/bin/claude"], "2.1.291 (Claude Code)\n"),
    );
    expect(r).toEqual({ ok: true, path: "/x/claude", version: "2.1.291" });
  });

  it("n'utilise pas le PATH si DEN_CLAUDE_PATH est introuvable", async () => {
    const r = await resolveClaudeBinary(
      { DEN_CLAUDE_PATH: "/x/claude", PATH: "/bin" },
      deps(["/bin/claude"], "2.1.291 (Claude Code)"),
    );
    expect(r.ok).toBe(false);
  });

  it("cherche claude dans le PATH", async () => {
    const r = await resolveClaudeBinary(
      { PATH: "/a:/b" },
      deps(["/b/claude"], "2.2.0 (Claude Code)"),
    );
    expect(r).toEqual({ ok: true, path: "/b/claude", version: "2.2.0" });
  });

  it("refuse une version trop ancienne", async () => {
    const r = await resolveClaudeBinary({ PATH: "/a" }, deps(["/a/claude"], "2.1.258 (Claude Code)"));
    expect(r.ok).toBe(false);
    expect(!r.ok && r.reason).toContain(MIN_CLAUDE_VERSION);
  });

  it("compare numériquement (2.1.1000 > 2.1.291)", async () => {
    const r = await resolveClaudeBinary({ PATH: "/a" }, deps(["/a/claude"], "2.1.1000 (Claude Code)"));
    expect(r.ok).toBe(true);
  });

  it("échoue sans claude dans le PATH", async () => {
    expect((await resolveClaudeBinary({ PATH: "/a" }, deps([], ""))).ok).toBe(false);
    expect((await resolveClaudeBinary({}, deps([], ""))).ok).toBe(false);
  });

  it("échoue si --version plante ou est illisible", async () => {
    expect((await resolveClaudeBinary({ PATH: "/a" }, deps(["/a/claude"], new Error("boom")))).ok).toBe(false);
    expect((await resolveClaudeBinary({ PATH: "/a" }, deps(["/a/claude"], "hello"))).ok).toBe(false);
  });
});

describe("claudeLaunchPlan", () => {
  it("utilise le claude système quand il est résolu", () => {
    expect(claudeLaunchPlan({ ok: true, path: "/x/claude", version: "2.1.291" }, false)).toEqual({
      kind: "system",
      path: "/x/claude",
    });
  });

  it("replie sur le SDK si claude est inutilisable et le repli disponible", () => {
    expect(claudeLaunchPlan({ ok: false, reason: "absent" }, true)).toEqual({
      kind: "sdk_fallback",
      reason: "absent",
    });
  });

  it("est fatal sans claude ni repli, message avec raison et version minimale", () => {
    const plan = claudeLaunchPlan({ ok: false, reason: "claude introuvable dans le PATH" }, false);
    expect(plan.kind).toBe("fatal");
    const message = plan.kind === "fatal" ? plan.message : "";
    expect(message.startsWith(`Claude Code introuvable ou trop ancien — installe Claude Code ≥ ${MIN_CLAUDE_VERSION}`)).toBe(true);
    expect(message).toContain("claude introuvable dans le PATH");
  });
});

describe("scrubApiKey", () => {
  it("retire ANTHROPIC_API_KEY et laisse le reste intact", () => {
    const env: NodeJS.ProcessEnv = { ANTHROPIC_API_KEY: "sk-x", PATH: "/a", HOME: "/h" };
    scrubApiKey(env);
    expect(env).toEqual({ PATH: "/a", HOME: "/h" });
  });

  it("ne plante pas si la clé est absente", () => {
    const env: NodeJS.ProcessEnv = { PATH: "/a" };
    expect(() => scrubApiKey(env)).not.toThrow();
    expect(env).toEqual({ PATH: "/a" });
  });
});
