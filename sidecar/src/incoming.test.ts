import { once } from "node:events";
import { PassThrough } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import type { DenProtocolMessage, SidecarToUIMessage } from "../../src/types/protocol";
import { readIncoming } from "./incoming";

function setup() {
  const input = new PassThrough();
  const sent: SidecarToUIMessage[] = [];
  const received: DenProtocolMessage[] = [];
  const onClose = vi.fn();
  readIncoming(input, {
    send: (m) => sent.push(m),
    onMessage: (m) => received.push(m),
    onClose,
  });
  return { input, sent, received, onClose };
}

describe("readIncoming", () => {
  it("livre intact un prompt contenant U+2028, U+2029 et U+0085", () => {
    const { input, sent, received } = setup();
    const text = "a b c\u0085d";
    input.write(`${JSON.stringify({ type: "user_message", id: "1", text })}\n`);

    expect(sent).toEqual([]);
    expect(received).toHaveLength(1);
    expect((received[0] as unknown as { text: string }).text).toBe(text);
  });

  it("reconstruit un caractère multi-octets coupé entre deux chunks", () => {
    const { input, received } = setup();
    const bytes = Buffer.from(`${JSON.stringify({ type: "user_message", id: "1", text: "é€😀" })}\n`);
    const cut = bytes.indexOf(0xe2) + 1;
    input.write(bytes.subarray(0, cut));
    input.write(bytes.subarray(cut));

    expect((received[0] as unknown as { text: string }).text).toBe("é€😀");
  });

  it("émet une erreur recoverable sur une ligne invalide, puis livre la ligne suivante", () => {
    const { input, sent, received } = setup();
    input.write('pas du json\n{"type":"interrupt"}\n');

    expect(sent).toEqual([
      { type: "error", message: expect.stringContaining("NDJSON invalide"), recoverable: true },
    ]);
    expect(received).toEqual([{ type: "interrupt" }]);
  });

  it("verrouille le tab (non recoverable) quand la ligne rejetée est un user_message", () => {
    const { input, sent, received } = setup();
    input.write('{"type":"user_message","id":"1","text":"tronqu\n');

    expect(sent).toEqual([
      { type: "error", message: expect.stringContaining("NDJSON invalide"), recoverable: false },
    ]);
    expect(received).toEqual([]);
  });

  it("livre les lignes suivantes du chunk quand onMessage jette", () => {
    const input = new PassThrough();
    const sent: SidecarToUIMessage[] = [];
    const received: DenProtocolMessage[] = [];
    readIncoming(input, {
      send: (m) => sent.push(m),
      onMessage: (m) => {
        if (m.type === "interrupt") throw new Error("boom");
        received.push(m);
      },
      onClose: vi.fn(),
    });
    input.write('{"type":"interrupt"}\n{"type":"set_mode","mode":"plan"}\n');

    expect(sent).toEqual([
      { type: "error", message: expect.stringContaining("boom"), recoverable: true },
    ]);
    expect(received).toEqual([{ type: "set_mode", mode: "plan" }]);
  });

  it("appelle onClose une seule fois quand stdin est détruit sans `end`", async () => {
    const { input, onClose } = setup();
    input.destroy();
    await once(input, "close");

    expect(onClose).toHaveBeenCalledOnce();
  });

  it("appelle onClose sur une erreur du flux", () => {
    const { input, onClose } = setup();
    input.emit("error", new Error("EPIPE"));

    expect(onClose).toHaveBeenCalledOnce();
  });

  it("accepte les fins de ligne CRLF", () => {
    const { input, sent, received } = setup();
    input.write('{"type":"interrupt"}\r\n');

    expect(sent).toEqual([]);
    expect(received).toEqual([{ type: "interrupt" }]);
  });

  it("ignore sans erreur une ligne blanche ou un \\r isolé", () => {
    const { input, sent, received } = setup();
    input.write('   \n\r\n{"type":"interrupt"}\n');

    expect(sent).toEqual([]);
    expect(received).toEqual([{ type: "interrupt" }]);
  });

  it("recompose une ligne répartie sur plusieurs chunks", () => {
    const { input, received } = setup();
    input.write('{"type":"set_');
    input.write('mode","mode":');
    expect(received).toEqual([]);
    input.write('"plan"}\n');

    expect(received).toEqual([{ type: "set_mode", mode: "plan" }]);
  });

  it("écarte un JSON `null` sans erreur ni message", () => {
    const { input, sent, received } = setup();
    input.write("null\n");

    expect(sent).toEqual([]);
    expect(received).toEqual([]);
  });

  it("livre une dernière ligne sans \\n puis appelle onClose à la fin du flux", async () => {
    const { input, received, onClose } = setup();
    input.write('{"type":"interrupt"}');
    expect(received).toEqual([]);

    input.end();
    await once(input, "end");
    expect(received).toEqual([{ type: "interrupt" }]);
    expect(onClose).toHaveBeenCalledOnce();
  });
});
