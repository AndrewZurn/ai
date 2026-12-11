import { Plugin } from "@opencode/plugin/tui"
import { Rpc } from "@opencode/plugin/rpc"
import { operatorDefinition } from "./lib/operator-protocol.js"
import { setupControls } from "./lib/tui-controls.js"
import { setupDeck } from "./deck-panel.tsx"

export default Plugin.define({
  id: "swarm.tui",
  setup(ctx) {
    const stopControls = setupControls(ctx, Rpc.define(operatorDefinition))
    setupDeck(ctx)
    return stopControls
  },
})
