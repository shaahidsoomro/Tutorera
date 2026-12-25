import { AgentContract, DataSensitivity, ToolContract } from "./contracts";
import { classifyIntent as classifyIntentWithPlanner } from "./planner";
import { AGENT_CONTRACTS } from "./toolRegistry";

export interface AgentCapability {
  name: string;
  description: string;
  permission: string;
  mutability: "read-only";
  dataSensitivity: DataSensitivity;
}

export interface AgentRegistryEntry extends AgentContract {
  capabilities: AgentCapability[];
}

const capabilityFor = (tool: ToolContract): AgentCapability => ({
  name: tool.name,
  description: tool.description,
  permission: tool.permissions[0] ?? "agent.manage",
  mutability: "read-only",
  dataSensitivity: tool.dataSensitivity,
});

export const AGENT_REGISTRY: AgentRegistryEntry[] = AGENT_CONTRACTS.map((agent) => ({
  ...agent,
  capabilities: agent.tools.map(capabilityFor),
}));

export function getAgentById(id: string): AgentRegistryEntry | undefined {
  return AGENT_REGISTRY.find((agent) => agent.id === id);
}

export function classifyIntent(query: string): {
  selectedAgents: string[];
  reasoning: string;
  intentId?: string;
  intentConfidence?: number;
  clarification?: {
    field: string;
    question: string;
    options?: string[];
  };
} {
  return classifyIntentWithPlanner(query);
}
