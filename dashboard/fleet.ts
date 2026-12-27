import { createActionButton, createBadge, createDefinitionList } from "./ui/components.js";
import type {
  FleetNodeAction,
  FleetNodeCapability,
  FleetNodeLifecycleState,
  FleetNodePresence,
  FleetNodeStatus,
} from "../src/contracts/fleet-v1.js";

type FleetPresence = FleetNodePresence;
export type FleetAction = FleetNodeAction["action"];
export type FleetNode = FleetNodeStatus;

export function fleetPresenceLabel(presence: FleetPresence, reportedActive = false): string {
  if (presence === "online" && reportedActive) return "Online · activity not assigned to a Soyuz run";
  return presence[0]!.toUpperCase() + presence.slice(1);
}

export function fleetActionConfirmation(action: FleetAction, node: FleetNode, capabilities: readonly string[] = []): string {
  const fingerprint = action === "rotate" ? node.rotation?.fingerprint : node.fingerprint;
  const identity = fingerprint ? `SHA-256 fingerprint: ${fingerprint}.` : "The expected key fingerprint is unavailable.";
  switch (action) {
    case "approve":
      return `Approve ${node.nodeId} with capacity 1 and capabilities ${capabilities.join(", ") || "none"}? ${identity} The node will remain paused until you enable it.`;
    case "reject":
      return `Reject the pending enrollment for ${node.nodeId}? ${identity}`;
    case "enable":
      return `Enable ${node.nodeId} for managed assignments? ${identity}`;
    case "drain":
      return `Drain ${node.nodeId}? It will receive no new assignments, and its current run can finish. ${identity}`;
    case "pause":
      return `Pause new assignments to ${node.nodeId}? Existing run callbacks can still finish. ${identity}`;
    case "revoke":
      return `Revoke ${node.nodeId} immediately? Its signed requests will stop working. Reconcile any active run before revoking. ${identity}`;
    case "rotate":
      return `Rotate ${node.nodeId} to generation ${node.rotation?.generation ?? "unknown"} and pause it? ${identity}`;
  }
}

export function renderFleetNodes(
  root: HTMLElement,
  nodes: readonly FleetNode[],
  onAction: (action: FleetAction, node: FleetNode, capabilities: string[]) => void,
): void {
  const document = root.ownerDocument;
  root.replaceChildren();
  if (nodes.length === 0) {
    const empty = document.createElement("p");
    empty.className = "fleet-empty";
    empty.textContent = "No nodes have enrolled.";
    root.appendChild(empty);
    return;
  }
  const list = document.createElement("div");
  list.className = "fleet-node-list";
  list.setAttribute("role", "list");
  for (const node of nodes) list.appendChild(createNodeCard(node, onAction, document));
  root.appendChild(list);
}

function createNodeCard(
  node: FleetNode,
  onAction: (action: FleetAction, node: FleetNode, capabilities: string[]) => void,
  document: Document,
): HTMLElement {
  const card = document.createElement("article");
  card.className = "card fleet-node";
  card.setAttribute("role", "listitem");
  card.appendChild(createNodeHeader(node, document));
  card.appendChild(createNodeFacts(node, document));
  card.appendChild(createNodeActions(node, onAction, document));
  return card;
}

function createNodeHeader(node: FleetNode, document: Document): HTMLElement {
  const header = document.createElement("header");
  header.className = "fleet-node__header";
  const title = document.createElement("h3");
  title.textContent = node.nodeId;
  const badges = document.createElement("div");
  badges.className = "fleet-node__badges";
  badges.appendChild(createBadge(`Registration: ${titleCase(node.state)}`, lifecycleTone(node.state), document));
  badges.appendChild(createBadge(`Presence: ${fleetPresenceLabel(node.presence, node.reportedActive)}`, presenceTone(node.presence), document));
  header.appendChild(title);
  header.appendChild(badges);
  return header;
}

function createNodeFacts(node: FleetNode, document: Document): HTMLElement {
  const facts: Array<[string, string]> = [
    ["Key fingerprint", node.fingerprint],
    ["Capacity", `${node.capacity} ${node.capacity === 1 ? "slot" : "slots"}`],
    ["Approved capabilities", node.capabilities.length ? node.capabilities.join(", ") : "None"],
    ["Last heartbeat", node.lastHeartbeatAt ?? "Not reported"],
    ["Software version", node.softwareVersion ?? "Not reported"],
    ["Architecture", node.architecture ?? "Not reported"],
  ];
  facts.push(...optionalNodeFacts(node));
  const details = createDefinitionList(facts, "data-list fleet-node__facts", document);
  for (const value of details.querySelectorAll("dd")) value.classList.add("fleet-node__value");
  return details;
}

function optionalNodeFacts(node: FleetNode): Array<[string, string]> {
  const facts: Array<[string, string]> = [];
  if (node.activeRunId) facts.push(["Current run", node.activeRunId]);
  if (node.enrollmentExpiresAt) facts.push(["Enrollment expires", node.enrollmentExpiresAt]);
  if (node.rotation) facts.push(["Pending rotation", `Generation ${node.rotation.generation} · ${node.rotation.fingerprint}`]);
  return facts;
}

function createNodeActions(
  node: FleetNode,
  onAction: (action: FleetAction, node: FleetNode, capabilities: string[]) => void,
  document: Document,
): HTMLElement {
  const actions = document.createElement("div");
  actions.className = "fleet-node__actions";
  actions.setAttribute("role", "group");
  actions.setAttribute("aria-label", `Actions for ${node.nodeId}`);
  const capabilitySelection = node.state === "pending" ? createCapabilityChoices(document) : null;
  if (capabilitySelection) actions.appendChild(capabilitySelection.fieldset);
  const capabilities = capabilitySelection?.choices ?? [];
  for (const action of availableActions(node)) actions.appendChild(createNodeActionControl({ action, node, onAction, capabilities, document }));
  return actions;
}

function createNodeActionControl(options: {
  action: FleetAction;
  node: FleetNode;
  onAction: (action: FleetAction, node: FleetNode, capabilities: string[]) => void;
  capabilities: Array<{ value: FleetNodeCapability; input: HTMLInputElement }>;
  document: Document;
}): HTMLButtonElement {
  const { action, node, onAction, capabilities, document } = options;
  const button = createActionButton(actionLabel(action), () => {
    const selected = capabilities.filter((choice) => choice.input.checked).map((choice) => choice.value);
    if (action === "approve" && selected.length === 0) return;
    onAction(action, node, selected);
  }, {
    variant: action === "enable" || action === "approve" ? "primary" : "secondary",
    ownerDocument: document,
  });
  if (action === "approve" && capabilities.every((choice) => !choice.input.checked)) button.disabled = true;
  if (action === "rotate" && !node.rotation) button.disabled = true;
  if (action === "approve") connectApprovalButton(button, capabilities);
  return button;
}

function connectApprovalButton(
  button: HTMLButtonElement,
  capabilities: Array<{ input: HTMLInputElement }>,
): void {
  for (const choice of capabilities) {
    choice.input.addEventListener("change", () => {
      button.disabled = capabilities.every((candidate) => !candidate.input.checked);
    });
  }
}

function createCapabilityChoices(document: Document): {
  fieldset: HTMLFieldSetElement;
  choices: Array<{ value: FleetNodeCapability; input: HTMLInputElement }>;
} {
  const choices: Array<{ value: FleetNodeCapability; input: HTMLInputElement }> = [];
  const fieldset = document.createElement("fieldset");
  fieldset.className = "fleet-node__capabilities";
  const legend = document.createElement("legend");
  legend.textContent = "Approve task capabilities (capacity is fixed at one)";
  fieldset.appendChild(legend);
  for (const value of ["task:patch", "task:inspect"] as const satisfies readonly FleetNodeCapability[]) {
    const wrapper = document.createElement("label");
    wrapper.className = "fleet-node__capability-choice";
    const input = document.createElement("input");
    input.type = "checkbox";
    input.value = value;
    const label = document.createElement("span");
    label.textContent = value;
    wrapper.appendChild(input);
    wrapper.appendChild(label);
    fieldset.appendChild(wrapper);
    choices.push({ value, input });
  }
  return { fieldset, choices };
}

function availableActions(node: FleetNode): FleetAction[] {
  if (node.state === "pending") return ["approve", "reject"];
  if (node.state === "paused") return ["enable", ...(node.rotation ? ["rotate" as const] : []), "revoke"];
  if (node.state === "enabled") return ["drain", "pause", "revoke"];
  if (node.state === "draining") return ["pause", ...(node.rotation ? ["rotate" as const] : []), "revoke"];
  return [];
}

function actionLabel(action: FleetAction): string {
  switch (action) {
    case "approve": return "Approve paused";
    case "reject": return "Reject";
    case "enable": return "Enable";
    case "drain": return "Drain";
    case "pause": return "Pause";
    case "revoke": return "Revoke";
    case "rotate": return "Rotate key";
  }
}

function titleCase(value: string): string {
  return value[0]!.toUpperCase() + value.slice(1);
}

function lifecycleTone(state: FleetNodeLifecycleState): "active" | "warning" | "success" | "danger" | "neutral" {
  if (state === "enabled") return "success";
  if (state === "draining" || state === "pending") return "warning";
  if (state === "revoked" || state === "rejected") return "danger";
  return "neutral";
}

function presenceTone(presence: FleetNodePresence): "active" | "warning" | "success" | "danger" | "neutral" {
  if (presence === "idle") return "success";
  if (presence === "busy") return "active";
  if (presence === "stale") return "warning";
  if (presence === "online") return "warning";
  return "neutral";
}
