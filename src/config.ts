import { readFileSync } from "node:fs";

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

export const agents = JSON.parse(
  readFileSync("config/agents.json", "utf8")
) as { defaultAgent: string; agents: AgentConfig[] };

export const policies = JSON.parse(
  readFileSync("config/policies.json", "utf8")
) as PolicyConfig;
