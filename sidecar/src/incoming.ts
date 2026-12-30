import type { DenProtocolMessage, SidecarToUIMessage } from "../../src/types/protocol";
import { NdjsonLineBuffer } from "../../src/tabs/ndjson";

// Le type vient en tête du JSON (`JSON.stringify({ type, … })`) : survit à une troncature de fin de ligne.
const USER_MESSAGE_PREFIX = /"type"\s*:\s*"user_message"/;

export function parseIncoming(line: string, send: (m: SidecarToUIMessage) => void): DenProtocolMessage | null {
  const trimmed = line.trim();
  if (trimmed.length === 0) return null;

  try {
    return JSON.parse(trimmed) as DenProtocolMessage;
  } catch (err) {
    // Un prompt perdu laisserait le tab en attente d'un `done` qui ne viendra jamais : on le verrouille.
    // Toute autre ligne rejetée reste recoverable (DEN-51) : elle ne doit pas verrouiller le tab.
    send({
      type: "error",
      message: `NDJSON invalide: ${String(err)}`,
      recoverable: !USER_MESSAGE_PREFIX.test(trimmed),
    });
    return null;
  }
}

/**
 * Remplace `readline` : il coupe aussi sur U+2028/2029/0085, que JSON.stringify
 * laisse bruts — le protocole NDJSON ne se découpe que sur `\n` (DEN-51).
 */
export function readIncoming(
  input: NodeJS.ReadableStream,
  handlers: {
    send: (m: SidecarToUIMessage) => void;
    onMessage: (m: DenProtocolMessage) => void;
    onClose: () => void;
  },
): void {
  const buffer = new NdjsonLineBuffer();
  const dispatch = (lines: string[]): void => {
    for (const line of lines) {
      const msg = parseIncoming(line, handlers.send);
      if (!msg) continue;
      // Un handler qui jette ne doit pas faire perdre les lignes suivantes du même chunk.
      try {
        handlers.onMessage(msg);
      } catch (err) {
        handlers.send({
          type: "error",
          message: `Message entrant non traité: ${err instanceof Error ? err.message : String(err)}`,
          recoverable: true,
        });
      }
    }
  };

  // `end`, `close` et `error` peuvent se suivre : la fermeture ne doit s'exécuter qu'une fois.
  let closed = false;
  const close = (): void => {
    if (closed) return;
    closed = true;
    handlers.onClose();
  };

  // Sans décodage utf8, un caractère multi-octets coupé entre deux chunks serait corrompu.
  input.setEncoding("utf8");
  input.on("data", (chunk: string) => dispatch(buffer.push(chunk)));
  input.on("end", () => {
    // Comme readline : une dernière ligne sans `\n` final est tout de même livrée.
    dispatch(buffer.push("\n"));
    close();
  });
  // stdin détruit ou en erreur (parent mort) n'émet pas toujours `end` : sans ça, ni nettoyage ni sortie.
  input.on("close", close);
  input.on("error", close);
}
