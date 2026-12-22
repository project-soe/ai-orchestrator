import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export interface AgentConfig {
  id: string;
  name: string;
  command: string;
  enabled: boolean;
  authModes: string[];
  preferredAuthMode: string;
  model?: string;
  priority: number;
}

export interface PolicyConfig {
  failoverMode: "confirm" | "automatic";
  routingPriority: "api-first" | "agent-first";
  recoveryMode: "next-task" | "immediate";
  maxAgentSwitchesPerTask: number;
  checkpointBeforeSwitch: boolean;
  singleWriterPerWorkspace: boolean;
  providerGateway: {
    name: string;
    baseUrl: string;
  };
}

// Resolve bundled configuration relative to this module, not process.cwd().
// This keeps the globally linked CLI usable from any project workspace.
const configDirectory = join(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  "config"
);

export const agents = JSON.parse(
  readFileSync(join(configDirectory, "agents.json"), "utf8")
) as { defaultAgent: string; agents: AgentConfig[] };

export const policies = JSON.parse(
  readFileSync(join(configDirectory, "policies.json"), "utf8")
) as PolicyConfig;
