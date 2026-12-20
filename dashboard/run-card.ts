import { createBadge, createCard, createDefinitionList, createTimestamp } from "./ui/components.js";
import { calculateRunMetrics, formatDuration } from "./run-metrics.js";
import { suggestedJevProfile } from "./jev-selection.js";
import { createJevAssessmentPanel, type JevAssessmentState, type JevRating } from "./jev-panel.js";
import type { JEV_PROFILE_ID } from "./jev-selection.js";
import { setListFocusItemId, setListFocusKey } from "./ui/list-focus.js";
import {
  formatMachineLabel,
  formatRepositoryName,
  formatTimestamp,
  getRunStatusPresentation,
} from "./presentation.js";

export interface DashboardRunSummary {
  status: string;
  runId: string;
  displayId: string;
  repoUrl: string;
  ref: string;
  origin: { type: string; id: string };
  retryOf: string | null;
  createdAt: string;
  queuedAt: string | null;
  startedAt: string | null;
  completedAt: string | null;
  stage: string | null;
  operationalHealth: "unknown" | "healthy" | "suspect_stalled";
  lastHeartbeatAt: string | null;
  outcomeSummary?: string | null;
  legacyPublished?: boolean;
  publication?: DashboardPublicationSummary | null;
  publicationStatusAvailable?: boolean;
  failureClass?: string | null;
  failureMessage?: string | null;
}

export interface DashboardPublicationSummary {
  state: string;
  attemptCount: number;
  nextAttemptAt: string | null;
  completedAt?: string | null;
}

export interface RunCardOptions {
  ownerDocument?: Document;
  now?: number;
  expanded?: boolean;
  jevState?: JevAssessmentState;
  onJevAssess?: (runId: string, profileId: JEV_PROFILE_ID) => void;
  onJevFeedback?: (runId: string, profileId: JEV_PROFILE_ID, rating: JevRating) => void;
  onCopyId?: (runId: string) => void;
  onDetailsToggle?: (
    run: DashboardRunSummary,
    details: HTMLDetailsElement,
    content: HTMLElement,
    expanded: boolean,
  ) => void;
}

/** Build the shared recent-run card, leaving data fetching and clipboard effects to its owner. */
export function createRunCard(run: DashboardRunSummary, options: RunCardOptions = {}): HTMLElement {
  const ownerDocument = options.ownerDocument ?? document;
  const { element: card, header, body, footer } = createCard({ className: "run-card" }, ownerDocument);
  card.dataset.runId = run.runId;
  setListFocusItemId(card, run.runId);
  header.className += " run-card__header";
  appendRunHeader(header, run, ownerDocument);
  appendRunFacts(body, run, options.now, ownerDocument);

  const statusPresentation = getRunStatusPresentation(run.status);
  appendRunOutcomeAndProgress(body, run, statusPresentation, ownerDocument);
  appendRunFailureAndHealth(body, run, statusPresentation, ownerDocument);
  appendJevPanel(body, run, options, ownerDocument);
  appendRunMetadata(footer, run, options, ownerDocument);
  appendRunDetails(footer, run, options, ownerDocument);
  return card;
}

function appendRunHeader(header: HTMLElement, run: DashboardRunSummary, ownerDocument: Document): void {
  const identity = ownerDocument.createElement("div");
  identity.className = "run-card__identity";
  const heading = ownerDocument.createElement("h2");
  heading.className = "card__title";
  heading.textContent = formatRepositoryName(run.repoUrl);
  const ref = ownerDocument.createElement("p");
  ref.className = "run-card__ref";
  ref.textContent = `Ref · ${run.ref || "Not reported"}`;
  identity.append(heading, ref);

  const statusPresentation = getRunStatusPresentation(run.status);
  const status = createBadge(`Status: ${statusPresentation.label}`, statusPresentation.tone, ownerDocument);
  const statuses = ownerDocument.createElement("div");
  statuses.className = "run-card__statuses";
  statuses.append(status);
  if (statusPresentation.active && run.operationalHealth === "suspect_stalled") {
    statuses.append(createBadge("Health: Suspect stalled", "warning", ownerDocument));
  }
  if (run.publication) {
    statuses.append(createBadge(`Publication: ${formatMachineLabel(run.publication.state)}`, publicationTone(run.publication.state), ownerDocument));
  } else if (run.legacyPublished) {
    statuses.append(createBadge("Publication: Legacy published", "success", ownerDocument));
  }
  header.append(identity, statuses);
}

function appendRunFacts(body: HTMLElement, run: DashboardRunSummary, now: number | undefined, ownerDocument: Document): void {
  const identifiers = ownerDocument.createElement("div");
  identifiers.className = "run-card__identifiers";
  const displayId = ownerDocument.createElement("p");
  displayId.className = "run-card__id";
  displayId.textContent = `Soyuz run · ${run.displayId}`;
  identifiers.append(displayId);
  body.append(identifiers, createTimestamp("Created", run.createdAt, "run-card__created", ownerDocument));

  const metrics = calculateRunMetrics(run, now);
  body.append(createDefinitionList([
    ["Run age", formatDuration(metrics.runAgeMs)],
    ["Queue", formatDuration(metrics.queueDurationMs)],
    ["Execution", formatDuration(metrics.executionDurationMs)],
    ["Heartbeat age", formatDuration(metrics.heartbeatAgeMs)],
  ], "data-list run-card__metrics", ownerDocument));
}

function appendRunOutcomeAndProgress(
  body: HTMLElement,
  run: DashboardRunSummary,
  statusPresentation: ReturnType<typeof getRunStatusPresentation>,
  ownerDocument: Document,
): void {
  if (run.outcomeSummary) {
    const outcome = ownerDocument.createElement("p");
    outcome.className = "run-card__outcome";
    outcome.textContent = run.outcomeSummary.slice(0, 500);
    body.append(outcome);
  }

  const progress = ownerDocument.createElement("p");
  progress.className = "run-card__progress";
  progress.textContent = statusPresentation.active
    ? [
      `Current stage · ${formatMachineLabel(run.stage)}`,
      run.operationalHealth === "suspect_stalled" || !run.lastHeartbeatAt ? "" : `Last check-in · ${formatTimestamp(run.lastHeartbeatAt)}`,
    ].filter(Boolean).join(" · ")
    : run.completedAt
      ? `Finished · ${formatTimestamp(run.completedAt)}`
      : "Run finished";
  body.append(progress);
}

function appendRunFailureAndHealth(
  body: HTMLElement,
  run: DashboardRunSummary,
  statusPresentation: ReturnType<typeof getRunStatusPresentation>,
  ownerDocument: Document,
): void {
  if (run.status === "failed") {
    const failure = ownerDocument.createElement("p");
    failure.className = "notice notice--danger run-card__failure";
    const failureClass = run.failureClass ? `${formatMachineLabel(run.failureClass)}: ` : "";
    failure.textContent = `${failureClass}${(run.failureMessage || "No failure details were reported.").slice(0, 500)}`;
    body.append(failure);
  }

  const health = ownerDocument.createElement("p");
  health.className = "notice notice--warning run-card__health";
  const lastHeartbeat = run.lastHeartbeatAt
    ? `No worker heartbeat since ${formatTimestamp(run.lastHeartbeatAt)}.`
    : "No worker heartbeat has been recorded.";
  health.textContent = run.operationalHealth === "suspect_stalled"
    ? `${lastHeartbeat} Soyuz still records this run as ${statusPresentation.label.toLowerCase()} because no terminal callback is recorded. Check Kaseki's local job and callback outbox. Confirm execution has stopped before retrying a blocked callback or attempting recovery.`
    : lastHeartbeat;
  health.hidden = !statusPresentation.active || run.operationalHealth !== "suspect_stalled";
  body.append(health);
}

function appendJevPanel(body: HTMLElement, run: DashboardRunSummary, options: RunCardOptions, ownerDocument: Document): void {
  const jevProfile = suggestedJevProfile(run);
  if (!jevProfile) return;
  const jevState = options.jevState?.profileId === jevProfile ? options.jevState : { status: "idle" as const };
  body.append(createJevAssessmentPanel({
    runId: run.runId,
    profileId: jevProfile,
    state: jevState,
    onAssess: (runId, profileId) => options.onJevAssess?.(runId, profileId),
    onFeedback: (rating) => options.onJevFeedback?.(run.runId, jevProfile, rating),
    ownerDocument,
  }));
}

function appendRunMetadata(footer: HTMLElement, run: DashboardRunSummary, options: RunCardOptions, ownerDocument: Document): void {
  const metadata = ownerDocument.createElement("details");
  metadata.className = "run-card__metadata";
  const summary = setListFocusKey(ownerDocument.createElement("summary"), "run-metadata");
  summary.textContent = "More run metadata · technical ID and timestamps";
  const content = ownerDocument.createElement("div");
  content.className = "details-content";
  const identifiers = ownerDocument.createElement("div");
  identifiers.className = "run-card__identifiers";
  const { technicalId, copyButton } = createTechnicalId(run, options, ownerDocument);
  identifiers.append(technicalId, copyButton);
  content.append(identifiers, createMetadataFacts(run, ownerDocument));
  metadata.append(summary, content);
  footer.append(metadata);
}

function createTechnicalId(run: DashboardRunSummary, options: RunCardOptions, ownerDocument: Document) {
  const technicalId = ownerDocument.createElement("p");
  technicalId.className = "run-card__technical-id";
  const labelText = ownerDocument.createElement("span");
  labelText.textContent = "Technical ID · ";
  const code = ownerDocument.createElement("code");
  code.textContent = run.runId;
  technicalId.append(labelText, code);

  const copyButton = setListFocusKey(ownerDocument.createElement("button"), "copy-id");
  copyButton.className = "button button--secondary run-card__copy-id";
  copyButton.type = "button";
  copyButton.textContent = "Copy ID";
  copyButton.setAttribute("aria-label", "Copy technical run ID");
  copyButton.addEventListener("click", () => options.onCopyId?.(run.runId));
  return { technicalId, copyButton };
}

function createMetadataFacts(run: DashboardRunSummary, ownerDocument: Document): HTMLElement {
  return createDefinitionList([
    ["Created", formatOptionalTimestamp(run.createdAt)],
    ["Queued", formatOptionalTimestamp(run.queuedAt)],
    ["Started", formatOptionalTimestamp(run.startedAt)],
    ["Completed", formatOptionalTimestamp(run.completedAt)],
  ], "data-list run-facts", ownerDocument);
}

function appendRunDetails(footer: HTMLElement, run: DashboardRunSummary, options: RunCardOptions, ownerDocument: Document): void {
  const details = ownerDocument.createElement("details");
  details.className = "run-card__details";
  const summary = setListFocusKey(ownerDocument.createElement("summary"), "run-details");
  summary.textContent = "View outcome, activity, and files";
  const content = ownerDocument.createElement("div");
  content.className = "details-content";
  details.append(summary, content);
  details.addEventListener("toggle", () => {
    options.onDetailsToggle?.(run, details, content, details.open);
  });
  details.open = options.expanded ?? false;
  footer.append(details);
}

function formatOptionalTimestamp(value: string | null): string {
  return value ? formatTimestamp(value) : "Not reported";
}

function publicationTone(state: string): "active" | "warning" | "success" | "danger" | "neutral" {
  switch (state) {
    case "pending":
    case "publishing":
      return "active";
    case "retryable_failure":
      return "warning";
    case "published":
      return "success";
    case "blocked":
      return "danger";
    default:
      return "neutral";
  }
}
