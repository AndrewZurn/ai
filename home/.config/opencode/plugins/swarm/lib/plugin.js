import { SwarmController } from "./controller.js"
import { inputs } from "./protocol.js"
import { acknowledgment, enrollmentFailureView, participantRole, statusView } from "./views.js"
import { repository } from "./snapshot.js"
import { orchestratorInstructions, reportOnlyInstructions } from "./instructions.js"
import { planCommand } from "./plan.js"
import { registerOperator } from "./operator.js"
import { registerDeck } from "./deck.js"
import { planFailureSummary } from "./plan-diagnostics.js"

const statusTools = new Set(["swarm_status", "swarm_context"])
const reportOnlyTools = new Set([...statusTools, "swarm_report"])
const toMs = (value, unit) => value === undefined ? undefined : value * unit

function readOnlyGit(command) {
  if (!/^[A-Za-z0-9_./:@^~+= -]+$/.test(command)) return false
  const [git, operation, ...args] = command.split(/ +/)
  if (git !== "git" || !["diff", "status", "log"].includes(operation)) return false
  const flags = {
    diff: /^(--(?:no-ext-diff|no-textconv|cached|staged|stat|name-only|name-status|numstat|shortstat|check|binary|no-color)|-U[0-9]+|--unified=[0-9]+)$/,
    status: /^(--(?:short|porcelain|branch|untracked-files|ignored)|-[sb])$/,
    log: /^(--(?:oneline|stat|name-only|name-status|no-color)|--max-count=[0-9]+|-[0-9]+)$/,
  }
  // Do not execute repository-configured diff helpers during a read-only review.
  const options = args.slice(0, args.includes("--") ? args.indexOf("--") : args.length)
  if (operation === "diff" &&
    !(options.includes("--no-ext-diff") && options.includes("--no-textconv"))) return false
  let paths = false
  return args.every(arg => {
    if (arg === "--") { paths = true; return true }
    return paths || !arg.startsWith("-") || flags[operation].test(arg)
  })
}

export async function setup(ctx, dependencies = {}) {
    let gate
    // The globally available orchestrator must fail closed even outside Git,
    // where controller tools and repository-specific hooks are not installed.
    await ctx.tool.hook("execute.before", async event => {
      const state = gate && await gate.inspect(event.sessionID)
      if (state?.reportOnly && !reportOnlyTools.has(event.tool)) {
        throw new Error("Swarm: report-only recovery permits only swarm_status, swarm_context, and swarm_report.")
      }
      if (event.tool !== "subagent") return
      const session = await ctx.session.get({ sessionID: event.sessionID })
      if (session.agent === "orchestrator" || (gate && (await gate.inspect(event.sessionID)).role)) {
        throw new Error("The swarm controller owns all agent dispatch.")
      }
    })

    // Other sessions outside repositories retain their normal behavior.
    let directory
    try {
      directory = await repository(ctx.location.directory)
    } catch {
      return
    }
    gate = new SwarmController(ctx, directory, {
      maxRounds: ctx.options.maxRounds,
      maxSubagentRetries: ctx.options.maxSubagentRetries,
      timeout: toMs(ctx.options.timeoutMinutes, 60_000),
      operationTimeout: toMs(ctx.options.operationTimeoutSeconds, 1000),
      candidateIgnore: ctx.options.candidateIgnore,
      ...dependencies,
    })
    const dispatchTargets = new Set([
      "builder", ...Object.keys(gate.workflow?.reviewers ?? {}),
    ])
    const resume = await registerOperator(ctx, gate, dependencies.operatorRpc)
    if (dependencies.deckRpc) await registerDeck(ctx, gate, dependencies.deckRpc)

    // Markdown creates the builder ID; derive its base prompt and permissions
    // from the resolved Build definition, without assigning a shared model.
    await ctx.agent.transform(editor => {
      const build = editor.get("build")
      if (!build || !editor.get("builder")) return
      editor.update("builder", agent => {
        agent.system = build.system
        agent.instructions = build.instructions
        agent.permissions = [
          ...build.permissions,
          { action: "subagent", resource: "*", effect: "deny" },
        ]
      })
    })

    await ctx.tool.transform(editor => {
      for (const [name, input] of Object.entries(inputs)) {
        editor.add({
          name: `swarm_${name}`,
          description: {
            start: "Enroll a required plan file for orchestrator review before any builder dispatch.",
            plan: "Orchestrator only: record plan review, targeted questions and user answers; release the builder only when the plan is clear.",
            select: "Orchestrator only: select specialists by description for this candidate; mandatory and selected reviewers run in parallel.",
            status: "Read status and bounded candidate-change diagnostics without changing requirements.",
            context: "Read a versioned detail section from the shared swarm ledger. Start with cursor empty; follow nextCursor until null.",
            triage: "Orchestrator only: classify every open finding as fix or dismiss, with reasons. Dismissal closes minor and nit findings; for blocker and major findings it is a proposal to the owning reviewer.",
            candidate: "Builder only: submit a candidate and a response to every open finding, then stop.",
            report: "Registered reviewer only: submit findings, resolution decisions, and a verdict.",
            report_html: "Orchestrator only: turn the approved ledger into an HTML summary in .swarms and open it in the browser.",
          }[name],
          input,
          options: { codemode: false },
          execute: async (input, context) => {
            const result = await gate.tool(name, input, context.sessionID, context.signal)
            const role = name === "context" ? null : participantRole(result, context.sessionID)
            return { content: JSON.stringify(name === "context" ? result
              : name === "status" ? statusView(result, role) : acknowledgment(result, name, role)) }
          },
        })
      }
    })

    await ctx.command.transform(editor => {
      editor.add({
        name: "swarm",
        description: "Build a task with mandatory reviewers and description-selected specialists in parallel",
        execute: async ({ sessionID, prompt }) => {
          const input = planCommand(prompt.text)
          const previous = await ctx.session.get({ sessionID })
          const priorRun = await ctx.storage.get(gate.key)
          const priorFailure = gate.lastPlanFailure?.id
          try {
            await ctx.session.switchAgent({ sessionID, agent: "orchestrator" })
            await gate.start(sessionID, input.task, prompt, input.plan, undefined, input.web)
          } catch (error) {
            // Do not strand a rejected enrollment on the read-only agent, but
            // keep orchestration if a new run was durably created before I/O failed.
            const current = await ctx.storage.get(gate.key)
            const session = await ctx.session.get({ sessionID })
            if (current?.id === priorRun?.id && session.agent === "orchestrator" &&
              session.location.directory === previous.location.directory) {
              await ctx.session.switchAgent({ sessionID, agent: previous.agent })
            }
            const failure = gate.lastPlanFailure
            if (failure?.id !== priorFailure && failure?.sessionID === sessionID &&
              failure?.trigger === "enrollment") {
              // Explain the attempted read without replacing the SDK rejection.
              await ctx.session.synthetic({ sessionID,
                text: `${planFailureSummary(failure)} Use /swarm-plan-diagnostic for detailed evidence.`,
              }).catch(() => {})
            }
            throw error
          }
          await ctx.session.synthetic({
            sessionID,
            text: "Swarm plan enrolled for orchestrator review; implementation has not started. Answer any targeted clarification questions; the builder starts when the plan is clear. /swarm-status checks progress. Start a side question with btw: or question: (case-insensitive, allowing leading whitespace) to leave the plan and workflow state unchanged; attachments are not added to the run. After implementation starts and before completion, ordinary messages pause the workflow as requirement changes and /swarm-resume continues after clarification. After APPROVED, ordinary messages leave the completed run unchanged. /swarm-cancel stops the run. Successful completion saves the HTML summary in <repository-root>/.swarms/ and attempts to open it in the browser.",
          })
        },
      })
      const reply = (name, description, read) => editor.add({
        name, description,
        execute: async ({ sessionID, prompt }) => {
          await ctx.session.synthetic({ sessionID, text: JSON.stringify(await read(sessionID, prompt)) })
        },
      })
      reply("swarm-plan-diagnostic", "Read this session's latest failed-enrollment diagnostic, including after reload",
        async sessionID => enrollmentFailureView(await gate.enrollmentDiagnostic(sessionID)))
      reply("swarm-status", "Inspect the current swarm run", async sessionID =>
        statusView(await gate.tool("status", {}, sessionID)))
      editor.add({
        name: "swarm-resume",
        description: "Resume a blocked swarm with optional clarification; renew exhausted review rounds",
        execute: ({ sessionID, prompt }) => resume(sessionID, prompt),
      })
      reply("swarm-cancel", "Cancel the current swarm run", async sessionID =>
        statusView(await gate.control(sessionID, "cancel")))
    })

    await ctx.session.hook("prompt", async event => {
      await gate.externalPrompt(event.sessionID, event.messageID, event.prompt, event.metadata)
    })
    await ctx.session.hook("context", async event => {
      const state = await gate.inspect(event.sessionID)
      if (event.agent === "orchestrator") {
        event.system.push({ type: "text", text: orchestratorInstructions })
      }
      if (!state.role) return
      event.system.push({
        type: "text",
        text: `Mandatory review gate: role=${state.role}, phase=${state.phase}. Use swarm_status for compact state and swarm_context for complete detail pages, including after compaction/reload. Context reference: ${JSON.stringify(state.contextRef)}. Orchestrator: own triage through swarm_triage; you may dismiss only minor and nit findings without the owning reviewer. Builder: implement only during BUILDING and follow orchestrator fix/dismiss decisions; submit swarm_candidate then stop. Reviewer: submit swarm_report then stop; only you may verify fixes or accept proposed dismissal of your findings. All participants: never launch subagents. The normal optional adversarial-review prompt does not apply to this enrolled workflow.`,
      })
      let allowed
      if (state.reportOnly) {
        event.system.push({ type: "text", text: reportOnlyInstructions })
        allowed = reportOnlyTools
      }
      // Limit tools as guidance, not as the authentication boundary. Executors
      // and the permission hook below recheck state at execution time.
      if (state.role !== "orchestrator" && (state.submitted ||
        ["BLOCKED", "CANCELLED", "APPROVED", "HANDOFF", "SELECTING", "REVIEW_HANDOFF", "TRIAGING", "REPORTING"].includes(state.phase))) {
        allowed = statusTools
      }
      if (allowed) {
        for (const name of Object.keys(event.tools)) if (!allowed.has(name)) delete event.tools[name]
      }
    })
    await ctx.permission.hook("evaluate", async event => {
      gate.observePlanPermission(event)
      const state = await gate.inspect(event.sessionID)
      const deny = message => { event.effect = "deny"; event.message = message }
      if (event.action === "subagent") {
        const session = await ctx.session.get({ sessionID: event.sessionID })
        if (session.agent === "orchestrator" &&
          (!event.resources.length || event.resources.some(resource =>
            !dispatchTargets.has(resource) && !state.dispatchTargets?.includes(resource)))) {
          return deny("Swarm: dispatch is limited to the builder and configured/enrolled reviewers.")
        }
        // This is a deny-only boundary. Never relax user deny/ask rules, including
        // blanket rules, by rewriting the resolved agent permissions or effects.
      }
      if (!state.role) return
      if ((state.role === "ui-design-reviewer" && event.action.startsWith("playwright_")) ||
        (state.role !== "ui-design-reviewer" && event.action.startsWith("ui_browser_"))) {
        return deny("Swarm: use your assigned browser server; parallel reviewers must not share browser state.")
      }
      if (["edit", "shell"].includes(event.action)) {
        const active = !state.submitted && !state.reportOnly
        const build = active && state.role === "builder" && state.phase === "BUILDING"
        const reviewing = active && state.phase === "REVIEWING"
        const test = reviewing && state.role === "test-engineer"
        const readOnlyReview = reviewing && !["builder", "orchestrator", "test-engineer"].includes(state.role) &&
          event.action === "shell" && event.resources.length > 0 && event.resources.every(readOnlyGit)
        if (!(build || readOnlyReview || (test && event.action === "shell"))) {
          deny("Swarm: only the active builder may edit; reviewers may only run permitted checks during review.")
        }
        // Active test engineers use the resolved agent/session shell policy.
        // Never force an allowed check to ask, or weaken an existing deny.
      }
    })
    const abort = new AbortController()
    let recovery
    let dirty = false
    let started = false
    const recover = () => {
      if (abort.signal.aborted) return
      dirty = true
      if (!started || recovery) return recovery
      recovery = (async () => {
        while (dirty && !abort.signal.aborted) {
          dirty = false
          try {
            await gate.reconcile()
          } catch (error) {
            if (abort.signal.aborted) break
            try { await gate.fail(error) }
            catch (failure) { console.error("swarm recovery failed", failure) }
          }
        }
      })().finally(() => {
        recovery = undefined
        dependencies.onRecovery?.()
      })
      return recovery
    }
    let listening = false
    const listen = () => {
      if (listening || abort.signal.aborted) return
      listening = true
      void (async () => {
        try {
          for await (const event of ctx.event.subscribe({
            types: ["session.execution.succeeded", "session.execution.failed",
              "session.execution.interrupted", "session.agent.selected", "session.moved", "filesystem.changed",
              "session.inbox.delivered", "permission.asked", "form.created"],
            signal: abort.signal,
          })) {
            if (event.location?.directory !== ctx.location.directory) continue
            if (event.type === "session.inbox.delivered") {
              void gate.observeDelivery(event.data).catch(error => {
                if (!abort.signal.aborted) console.error("swarm delivery observation failed", error)
              })
              continue
            }
            if (event.type === "permission.asked" || event.type === "form.created") {
              // Each event has its own storage key. A slow write must not
              // delay recovery or other attention events on this stream.
              void gate.recordDeckAttention?.(event, abort.signal).catch(error => {
                if (!abort.signal.aborted) console.error("swarm signal log write failed", error)
              })
              continue
            }
            // Session operations can themselves publish events on this stream.
            void recover()
          }
        } catch (error) {
          if (!abort.signal.aborted) console.error("swarm event stream failed; recovery sweep will reconnect", error)
        } finally {
          listening = false
        }
      })()
    }
    listen()
    const timer = setInterval(() => { listen(); void recover() }, 30_000)
    timer.unref?.()
    // Prompt admission waits for location plugins to be ready. Recovery may
    // dispatch prompts, so it must never be awaited by plugin setup itself.
    const startup = setTimeout(() => { started = true; void recover() }, 0)
    return async () => {
      clearTimeout(startup)
      clearInterval(timer)
      abort.abort()
      gate.close()
      // Do not let a broken event source or an uncooperative SDK operation hold
      // location shutdown. Detached work already has rejection handlers.
    }
}
