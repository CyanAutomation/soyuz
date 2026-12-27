import { expect, it } from "vitest";
import { parseHTML } from "linkedom";
import { fleetActionConfirmation, fleetPresenceLabel, renderFleetNodes, type FleetNode } from "../dashboard/fleet";

it("renders fleet lifecycle, explicit capability approval, heartbeat state, and safe action confirmation", () => {
  const document = parseHTML("<!doctype html><html><body><div id=nodes></div></body></html>").document;
  const root = document.querySelector<HTMLElement>("#nodes")!;
  const node: FleetNode = {
    nodeId: "node-alpha",
    generation: 1,
    state: "pending",
    fingerprint: "ab".repeat(32),
    capacity: 0,
    capabilities: [],
    presence: "unknown",
    lastHeartbeatAt: null,
    reportedActive: false,
  };
  const actions: Array<{ action: string; capabilities: string[] }> = [];

  renderFleetNodes(root, [node], (action, _node, capabilities) => actions.push({ action, capabilities }));
  expect(root.textContent).toContain("Registration: Pending");
  expect(root.textContent).toContain("Presence: Unknown");
  expect(root.textContent).toContain(node.fingerprint);
  expect(root.textContent).toContain("Approve task capabilities (capacity is fixed at one)");
  expect(fleetPresenceLabel("online", true)).toContain("activity not assigned to a Soyuz run");
  expect(fleetActionConfirmation("approve", node, ["task:patch"])).toContain(node.fingerprint);

  const checkboxes = [...root.querySelectorAll<HTMLInputElement>("input[type=checkbox]")];
  checkboxes[0]!.checked = true;
  checkboxes[0]!.dispatchEvent(new document.defaultView!.Event("change"));
  const approve = [...root.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent === "Approve paused")!;
  expect(approve.disabled).toBe(false);
  approve.dispatchEvent(new document.defaultView!.Event("click"));
  expect(actions).toEqual([{ action: "approve", capabilities: ["task:patch"] }]);
});
