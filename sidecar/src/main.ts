/**
 * Sidecar Den — un process par session/tab (cf. CLAUDE.md racine : un crash
 * n'emporte qu'un tab).
 *
 * Lit du NDJSON sur stdin (protocole UI->sidecar, cf.
 * src/types/protocol.ts), pilote le Agent SDK via `query()` en mode
 * "streaming input" (requis pour `Query.interrupt()` — cf. sdk.d.ts :
 * "Only available in streaming input mode"), relaie ses messages en NDJSON
 * sur stdout (protocole sidecar->UI).
 *
 * AUCUNE clé API dans l'environnement de ce process : l'auth passe par
 * l'OAuth du CLI Claude Code déjà loggé (apiKeySource "none"). Une
 * ANTHROPIC_API_KEY en env primerait et basculerait en facturation API —
 * cf. CLAUDE.md racine, incident 2026-08-24. (Le retrait de la variable
 * d'environnement est la responsabilité du process parent Rust, cf.
 * src-tauri/src/sidecar.rs — ce process hérite l'env qu'on lui donne.)
 *
 * Le cwd de la session est celui du process lui-même : Rust spawn ce
 * process avec `Command::current_dir(cwd)` (cf. src-tauri/src/sidecar.rs),
 * et le SDK utilise `process.cwd()` par défaut (cf. `Options.cwd` dans
 * sdk.d.ts) — aucun besoin de le repasser explicitement ici.
 */
import "./scrubEnv";
import { query, type SDKUserMessage, type SlashCommand } from "@anthropic-ai/claude-agent-sdk";
import {
  isInterruptMessage,
  isModClientFault,
  isModClientModule,
  isModClientPress,
  isModCopyResult,
  isModInput,
  isModMessage,
  isModPaneAction,
  isModPress,
  isModRender,
  isModSelect,
  isPermissionResponse,
  isQuestionResponse,
  isSetModeMessage,
  isSetModelMessage,
  isUserMessage,
  type DenProtocolMessage,
  type PermissionModeId,
  type SidecarToUIMessage,
  type UserMessage,
} from "../../src/types/protocol";
import { mergeCommands } from "./commands";
import { applySetModel, createModelsFeed, ModelTracker, modelChangedFor, retryWithDelays, unrefWait } from "./models";
import { claudeLaunchPlan, resolveClaudeBinary } from "./claudeBinary";
import { readIncoming } from "./incoming";
import { resolveInitialMode } from "./initialMode";
import { ModSurface } from "./modSurface";
import { commandOutputOf, durationMsOf, subagentReportOf, subagentStepsOf, subagentUpdateOf, toolResultsOf } from "./sdkMessages";
import { PermissionBroker } from "./permissions";
import { buildUserContent } from "./userContent";

function send(message: SidecarToUIMessage): void {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

/**
 * Câblage `canUseTool` (lot "surface interactive") : émet un
 * `permission_request`/`question_request` sur stdout pour chaque tool call
 * nécessitant une décision (`ExitPlanMode` inclus — un tool comme un autre
 * de ce point de vue) et attend la réponse corrélée reçue sur stdin (cf.
 * `permissions.ts`).
 */
const permissionBroker = new PermissionBroker(send);

/**
 * File d'entrée du mode "streaming input" du SDK : chaque `user_message` reçu
 * sur stdin est poussé ici, consommé par le générateur async passé en
 * `prompt` à `query()`. Ce mode (plutôt qu'un `query()` par tour, comme au
 * lot 0) garde une session unique vivante pour tout le process — condition
 * pour que `Query.interrupt()` soit disponible.
 */
class UserMessageQueue implements AsyncIterable<SDKUserMessage> {
  private buffered: SDKUserMessage[] = [];
  private waiters: Array<(msg: SDKUserMessage) => void> = [];

  push(msg: SDKUserMessage): void {
    const waiter = this.waiters.shift();
    if (waiter) {
      waiter(msg);
      return;
    }
    this.buffered.push(msg);
  }

  async *[Symbol.asyncIterator](): AsyncGenerator<SDKUserMessage> {
    for (;;) {
      const next = this.buffered.shift();
      if (next) {
        yield next;
        continue;
      }
      yield await new Promise<SDKUserMessage>((resolve) => {
        this.waiters.push(resolve);
      });
    }
  }
}

const inputQueue = new UserMessageQueue();

/**
 * File des identifiants de corrélation (`UserMessage.id`) des tours soumis
 * mais pas encore clos par un `result`. Le CLI traite les tours dans l'ordre
 * de soumission en mode streaming input — le premier de la file est donc
 * toujours celui en cours de traitement.
 */
const pendingTurnIds: string[] = [];

function currentTurnId(): string {
  return pendingTurnIds[0] ?? "unknown";
}

/**
 * État du streaming réel (DEN-10 lot 1b, `includePartialMessages: true`).
 *
 * `streamingMessageId` : id du message API (`message.id`, stable entre le
 * `message_start` et le `assistant` final qui le clôt) actuellement en cours
 * de stream — posé au `message_start`, jamais lu ailleurs qu'au moment d'un
 * `text_delta`.
 *
 * `streamedTextMessageIds` : ids des messages pour lesquels AU MOINS UN
 * `text_delta` a effectivement été relayé. Dédup PAR OBSERVATION (pas "tout
 * `assistant` texte est un doublon") : on n'ignore un bloc `text` du message
 * `assistant` final que si on a nous-même streamé du texte pour ce
 * `message.id`. C'est ce qui garde vivant le cas S-b (sonde 05/09) — un tour
 * comme `/model claude-inexistant-99` produit un `assistant` texte SANS
 * aucun `stream_event` avant lui (sdk.d.ts l.3283 : "a turn that produces no
 * stream events still stamps its first assistant message") ; ignorer ce
 * bloc à l'aveugle le perdrait en silence.
 */
let streamingMessageId: string | null = null;
const streamedTextMessageIds = new Set<string>();

function handleUserMessage(msg: UserMessage): void {
  if (!activeQuery()) return;
  pendingTurnIds.push(msg.id);
  inputQueue.push({
    type: "user",
    message: { role: "user", content: buildUserContent(msg) },
    parent_tool_use_id: null,
  });
}

/**
 * Change le mode de permission de la session en cours (sélecteur de mode
 * côté UI, cf. DEN-03). En cas d'échec de `setPermissionMode` (mode inconnu
 * du CLI, session déjà terminée...), on remonte une erreur récupérable sans
 * émettre de `mode_changed` — l'UI garde alors le mode affiché précédent.
 */
async function handleSetMode(mode: PermissionModeId): Promise<void> {
  const q = activeQuery();
  if (!q) return;
  try {
    await q.setPermissionMode(mode);
    send({ type: "mode_changed", mode });
  } catch (err) {
    send({
      type: "error",
      message: err instanceof Error ? err.message : String(err),
      recoverable: true,
    });
  }
}

/** Change le modèle (DEN-64) : succès silencieux, confirmé par le `session_info` du tour suivant. */
async function handleSetModel(model: string): Promise<void> {
  const q = activeQuery();
  if (!q) return;
  return applySetModel((m) => q.setModel(m), model, send, () => modelTracker.onSetModelAccepted());
}

const modelTracker = new ModelTracker();

/**
 * Mods (DEN-32) : le binaire embarqué du SDK n'a pas de moteur de mods, on
 * lance donc le `claude` système et on s'y attache comme surface "desktop".
 * Repli sur le binaire du SDK si indisponible — la surface reste alors non
 * attachée et les `mod_*` reçoivent une réponse en erreur.
 */
const modSurface = new ModSurface({ send });
const claude = await resolveClaudeBinary(process.env);
// Binaire compilé (Bun) : le CLI du SDK n'est pas embarqué, pas de repli possible.
const launchPlan = claudeLaunchPlan(claude, !("Bun" in globalThis));
if (launchPlan.kind === "sdk_fallback") send({ type: "mods_unavailable", reason: launchPlan.reason });
const fatalMessage = launchPlan.kind === "fatal" ? launchPlan.message : undefined;
if (fatalMessage) send({ type: "error", message: fatalMessage, recoverable: false });

// Absent en cas fatal (SDK jamais lancé) : les handlers passent par activeQuery().
const queryHandle: ReturnType<typeof query> | undefined =
  launchPlan.kind === "fatal" ? undefined : query({
  prompt: inputQueue,
  // `includePartialMessages` (DEN-10 lot 1b) : sans ce flag, les messages
  // `assistant` arrivent ENTIERS en fin de génération (silence total pendant
  // le tour, cf. sonde 05/09) — avec lui, le SDK émet en plus des
  // `stream_event` (`SDKPartialAssistantMessage`, sdk.d.ts l.4748) au fil de
  // la génération, relayés en `assistant_delta` ci-dessous.
  options: {
    canUseTool: permissionBroker.canUseTool,
    includePartialMessages: true,
    // Resynchro immédiate après un /model tapé ; source "sdk" = notre propre set_model, exclu.
    hooks: {
      PostModelSwitch: [
        {
          hooks: [
            async (input) => {
              if (input.hook_event_name === "PostModelSwitch") {
                const hooked = modelChangedFor(input);
                const changed = hooked && modelTracker.onHook(hooked.model);
                if (changed) send(changed);
              }
              return {};
            },
          ],
        },
      ],
    },
    permissionMode: resolveInitialMode(process.env),
    ...(launchPlan.kind === "system" && {
      pathToClaudeCodeExecutable: launchPlan.path,
      spawnClaudeCodeProcess: (o) => modSurface.spawn(o),
    }),
  },
});

/** Le handle, ou (cas fatal) une erreur récupérable à l'appelant plutôt qu'un silence. */
function activeQuery(): ReturnType<typeof query> | undefined {
  if (queryHandle) return queryHandle;
  send({ type: "error", message: fatalMessage ?? "Session indisponible.", recoverable: true });
  return undefined;
}

let supported: SlashCommand[] = [];
let supportedLoaded = false;
let supportedVersion = 0;
let initNames: string[] = [];
let terminalOnly: string[] = [];

// La liste REMPLACE la précédente côté UI : l'émettre plusieurs fois est sans risque.
function publishCommands(): void {
  send({ type: "commands", commands: mergeCommands(supported, initNames, terminalOnly) });
}

function setSupported(list: SlashCommand[]): void {
  supported = list;
  supportedLoaded = true;
  supportedVersion++;
  publishCommands();
}

function fetchCommands(q: ReturnType<typeof query>): void {
  // Un push plus frais (commands_changed) pendant le fetch rend ce résultat périmé.
  const version = supportedVersion;
  q.supportedCommands()
    .then((list) => {
      if (supportedVersion === version) setSupported(list);
    })
    .catch(() => {
      // Best-effort : l'autocomplete est un confort, jamais une raison de planter le sidecar.
    });
}

// Non bloquant : la liste part dès l'ouverture du tab, avant tout prompt.
if (queryHandle) fetchCommands(queryHandle);

// Jamais appelé en cas fatal (aucun fetch ni pump) ; la liste vide satisfait le typage.
const modelsFeed = createModelsFeed({ list: async () => (queryHandle ? queryHandle.supportedModels() : []), send });
if (queryHandle) modelsFeed.fetch();

// Best-effort : affiche le modèle avant le 1er init (émis seulement au premier tour).
function fetchInitialModel(q: ReturnType<typeof query>): void {
  retryWithDelays(() => q.getContextUsage({ detail: "summary" }), [500, 1500], unrefWait)
    .then((usage) => {
      const changed = modelTracker.onInitialModel(usage.model);
      if (changed) send(changed);
    })
    .catch(() => {
      // Repli : le modèle s'affichera au premier init.
    });
}

if (queryHandle) fetchInitialModel(queryHandle);

// Tâches sous-agents retenues (task_started accepté) : filtre les task_* des autres types de tâches.
const knownTasks = new Set<string>();
// Ids des SubagentHandback vus : leur tool_result (message suivant) ne doit pas devenir une étape orpheline.
const handbackIds = new Set<string>();

async function pump(q: ReturnType<typeof query>): Promise<void> {
  try {
    for await (const sdkMessage of q) {
      if (sdkMessage.type === "system" && sdkMessage.subtype === "init") {
        send({
          type: "session_info",
          sessionId: sdkMessage.session_id,
          model: modelTracker.onInit(sdkMessage.model, sdkMessage.permissionMode),
          apiKeySource: sdkMessage.apiKeySource,
        });
        send({ type: "mode_changed", mode: sdkMessage.permissionMode });
        initNames = sdkMessage.slash_commands ?? [];
        terminalOnly = sdkMessage.terminal_slash_commands ?? [];
        publishCommands();
        // Repli si la requête émise à la création n'a rien donné.
        if (!supportedLoaded) fetchCommands(q);
        // Republie le cache (premier envoi possiblement perdu) ; SDK rappelé seulement si vide.
        modelsFeed.onInit();
      } else if (sdkMessage.type === "system" && sdkMessage.subtype === "commands_changed") {
        setSupported(sdkMessage.commands);
      } else if (sdkMessage.type === "system" && sdkMessage.subtype === "status") {
        // Le CLI pousse un status avec permissionMode après une sortie de
        // plan mode gérée par lui-même (cf. sonde runtime : ExitPlanMode
        // n'a pas besoin de cas spécial côté broker) ou tout autre
        // changement de mode déclenché hors `set_mode` (ex. setPermissionMode
        // côté CLI). L'UI est idempotente sur les doublons avec le point 1.
        if (sdkMessage.permissionMode) {
          send({ type: "mode_changed", mode: sdkMessage.permissionMode });
        }
      } else if (
        sdkMessage.type === "system" &&
        ["task_started", "task_progress", "task_updated", "task_notification"].includes(sdkMessage.subtype)
      ) {
        const u = subagentUpdateOf(sdkMessage, knownTasks);
        if (u) send(u);
      } else if (
        (sdkMessage.type === "assistant" || sdkMessage.type === "user") &&
        sdkMessage.parent_tool_use_id != null
      ) {
        // Messages internes d'un sous-agent : rapport + étapes tronquées, jamais le flux brut.
        const r = subagentReportOf(sdkMessage);
        if (r) send(r);
        for (const step of subagentStepsOf(sdkMessage, handbackIds)) send(step);
        continue;
      } else if (sdkMessage.type === "stream_event") {
        // Sous-agents : `parent_tool_use_id` non nul = event d'un sous-agent, ignoré
        // (pas de `forwardSubagentText`) ; ses assistant/user sont filtrés plus haut.
        if (sdkMessage.parent_tool_use_id !== null) {
          continue;
        }
        const event = sdkMessage.event;
        if (event.type === "message_start") {
          streamingMessageId = event.message.id;
        } else if (
          event.type === "content_block_delta" &&
          event.delta.type === "text_delta"
        ) {
          // On note avoir streamé du texte pour CE message.id — c'est cette
          // observation, pas la simple présence d'un `assistant` texte, qui
          // pilote la dédup au message final (cf. docstring
          // `streamedTextMessageIds`).
          if (streamingMessageId !== null) {
            streamedTextMessageIds.add(streamingMessageId);
          }
          send({
            type: "assistant_delta",
            id: currentTurnId(),
            text: event.delta.text,
          });
        }
        // Tout autre event (thinking_delta — jamais relayé, input_json_delta,
        // content_block_start/stop, message_delta/stop, ping...) : rien à
        // faire ici.
      } else if (sdkMessage.type === "assistant") {
        const modelChanged = modelTracker.onAssistant(sdkMessage.message.model, sdkMessage.parent_tool_use_id);
        if (modelChanged) send(modelChanged);
        // Sortie de commande slash : message synthétique, rendu par command_output et jamais comme texte assistant.
        const commandOutput = commandOutputOf(sdkMessage);
        if (commandOutput) {
          send({ type: "command_output", id: currentTurnId(), ...commandOutput });
          continue;
        }
        for (const block of sdkMessage.message.content) {
          if (block.type === "text") {
            // Sonde 05/09 : le message `assistant` final répète tout le
            // texte déjà envoyé par les `stream_event` (même `message.id`)
            // — sans cette dédup, l'UI afficherait le texte deux fois. Cas
            // S-b (voir docstring `streamedTextMessageIds`) : ce message.id
            // n'a jamais été streamé, donc le `has` est faux et le texte est
            // bien relayé — seul filet de sécurité pour ce cas.
            if (streamedTextMessageIds.has(sdkMessage.message.id)) {
              continue;
            }
            send({
              type: "assistant_delta",
              id: currentTurnId(),
              text: block.text,
            });
          } else if (block.type === "tool_use") {
            send({
              type: "tool_use",
              id: currentTurnId(),
              toolUseId: block.id,
              name: block.name,
              input: block.input,
            });
          }
        }
      } else if (sdkMessage.type === "user") {
        // Le CLI ré-émet ici, en type "user", les tool_result répondant aux
        // tool_use annoncés par l'assistant (cf. sdk.d.ts : "the CLI emits
        // them for user-role content it adds to the conversation itself,
        // chiefly the tool_result blocks").
        for (const r of toolResultsOf(sdkMessage)) {
          send({
            type: "tool_result",
            id: currentTurnId(),
            toolUseId: r.toolUseId,
            output: r.output,
            ...(r.structured !== undefined ? { structured: r.structured } : {}),
            isError: r.isError,
          });
        }
      } else if (sdkMessage.type === "conversation_reset") {
        // /clear, sortie de plan mode ou fresh-session flow (cf. sdk.d.ts
        // `SDKConversationResetMessage`) : jamais de string-matching sur
        // "/clear" ici, le SDK nous le dit explicitement par ce type.
        knownTasks.clear();
        handbackIds.clear();
        send({
          type: "conversation_reset",
          sessionId: sdkMessage.session_id,
          newConversationId: sdkMessage.new_conversation_id,
        });
      } else if (sdkMessage.type === "result") {
        // Reset par tour (DEN-10 lot 1b) : la dédup ne doit pas fuiter sur le
        // tour suivant — un `message.id` réutilisé par erreur (ou un état
        // resté à un ancien id) avalerait à tort le texte d'un nouveau tour.
        modelTracker.onResult();
        streamedTextMessageIds.clear();
        streamingMessageId = null;
        pendingTurnIds.shift();
        // Sonde S-a (05/09) : un tour interrompu via `queryHandle.interrupt()`
        // se termine par `is_error: true, terminal_reason: "aborted_streaming"`
        // (et de même pour "aborted_tools") — ce n'est pas une erreur, c'est
        // l'utilisateur qui a stoppé le tour (ex. Escap côté UI). Émettre
        // `error` ici rendrait le tab "error" sticky (cf. lifecycle.ts) pour
        // un Stop normal. Les autres `is_error` partent en `error` recoverable :
        // le tab reste utilisable et le `done` qui suit clôt le tour.
        const isUserInterrupt =
          sdkMessage.is_error &&
          (sdkMessage.terminal_reason === "aborted_streaming" ||
            sdkMessage.terminal_reason === "aborted_tools");
        if (sdkMessage.is_error && !isUserInterrupt) {
          // subtype "success" avec is_error: le texte d'erreur est dans
          // `result` (cf. sdk.d.ts). Les autres subtypes ("error_*") le
          // portent dans `errors`.
          const errorText =
            sdkMessage.subtype === "success"
              ? sdkMessage.result
              : sdkMessage.errors.join("; ");
          send({
            type: "error",
            message: errorText || "The turn ended with an error.",
            recoverable: true,
          });
        }
        send({
          type: "done",
          sessionId: sdkMessage.session_id,
          ...(durationMsOf(sdkMessage) !== undefined ? { durationMs: durationMsOf(sdkMessage) } : {}),
        });
      }
    }
  } catch (err) {
    send({
      type: "error",
      message: err instanceof Error ? err.message : String(err),
    });
  }
}

if (queryHandle) void pump(queryHandle);

function handleIncoming(msg: DenProtocolMessage): void {
  if (isUserMessage(msg)) {
    handleUserMessage(msg);
  } else if (isInterruptMessage(msg)) {
    void queryHandle?.interrupt();
  } else if (isPermissionResponse(msg)) {
    permissionBroker.handlePermissionResponse(msg);
  } else if (isQuestionResponse(msg)) {
    permissionBroker.handleQuestionResponse(msg);
  } else if (isSetModeMessage(msg)) {
    void handleSetMode(msg.mode);
  } else if (isSetModelMessage(msg)) {
    void handleSetModel(msg.model);
  } else if (isModRender(msg) || isModPress(msg) || isModInput(msg) || isModSelect(msg)) {
    modSurface.handleUiMessage(msg);
  } else if (isModPaneAction(msg)) {
    modSurface.handlePaneAction(msg);
  } else if (isModCopyResult(msg)) {
    modSurface.handleCopyResult(msg);
  } else if (isModClientModule(msg)) {
    modSurface.handleClientModule(msg);
  } else if (isModClientPress(msg)) {
    modSurface.handleClientPress(msg);
  } else if (isModMessage(msg)) {
    modSurface.handleMessage(msg);
  } else if (isModClientFault(msg)) {
    modSurface.handleClientFault(msg);
  }
}

/**
 * Auto-terminaison (DEN-06) : le CLI claude et le wrapper tsx ne meurent
 * qu'en cascade de LA mort de CE process (node main.ts) — sans elle, l'EOF
 * sur stdin (drop du ChildStdin côté Rust) est bien reçu ici (cf.
 * `onClose` de `readIncoming` ci-dessous) mais ne suffisait pas à faire sortir
 * main.ts, laissant tout l'arbre en fuite derrière lui. `interrupt()`
 * tente une sortie propre de la query en cours (best-effort : elle peut
 * déjà être terminée, d'où le `.catch`) ; le timer hard-exit couvre le cas
 * où `interrupt()` ne résout jamais. Idempotente (garde `dying`) : le
 * watchdog ppid ci-dessous et `onClose` de `readIncoming` peuvent tous deux
 * l'invoquer.
 */
let dying = false;
function dieGracefully(): void {
  if (dying) return;
  dying = true;
  // Jamais `.unref()` : ce timer doit tenir l'event loop ouverte jusqu'à
  // son déclenchement pour garantir la sortie même si `interrupt()` pend
  // indéfiniment (sans lui, un event loop par ailleurs vide pourrait sortir
  // avant l'échéance, mais rien ne le garantit dans le cas contraire).
  setTimeout(() => process.exit(0), 2000);
  (queryHandle?.interrupt() ?? Promise.resolve())
    .catch(() => {
      // Query déjà terminée/jamais démarrée — sans conséquence, on sort
      // quand même.
    })
    .then(() => process.exit(0));
}

// Filet de sécurité : stdin fermé (process en train de s'arrêter) avant que
// le SDK n'ait signalé l'abandon d'un tool call en attente de décision —
// cf. docstring `PermissionBroker.rejectAllPending`.
readIncoming(process.stdin, {
  send,
  onMessage: handleIncoming,
  onClose: () => {
    permissionBroker.rejectAllPending();
    dieGracefully();
  },
});

/**
 * Watchdog parent (DEN-06) : si le process Rust meurt sans passer par le
 * retrait de registre habituel (crash, kill -9...) et que l'EOF stdin se
 * perd, ce sidecar resterait orphelin indéfiniment. `process.ppid` ne
 * suffit PAS : ce process (node main.ts) est un FILS du wrapper tsx, pas du
 * process Rust — un crash de Rust orpheline le tsx (qui survit, reparenté à
 * launchd) sans jamais changer le ppid vu d'ici. On sonde donc directement
 * le PID Rust transmis au spawn (`DEN_PARENT_PID`, cf.
 * src-tauri/src/sidecar.rs) via `kill(pid, 0)` — signal nul, pur test
 * d'existence. Un throw (ESRCH : mort ; EPERM : PID recyclé par un process
 * d'un autre user, donc le parent est mort aussi) = mourir. Le test
 * `ppid === 1` reste en complément pour le cas symétrique : le wrapper tsx
 * meurt seul et ce node est reparenté à launchd. Un sidecar orphelin n'est
 * JAMAIS légitime, peu importe la cause de la mort du parent.
 */
const parentPid = Number(process.env.DEN_PARENT_PID);
setInterval(() => {
  if (process.ppid === 1) {
    dieGracefully();
    return;
  }
  if (Number.isInteger(parentPid) && parentPid > 0) {
    try {
      process.kill(parentPid, 0);
    } catch {
      dieGracefully();
    }
  }
}, 2000);
