import { fetchJson, HttpError } from "./api.js";
import { jevAssessmentErrorMessage } from "./jev-errors.js";
import { revokeAccessToken } from "./auth-api.js";
import { renderAuthUi } from "./auth-ui.js";
import { createSnackBarController } from "./snackbar.js";
import { createDefinitionList, setButtonBusy, setNotice as renderNotice, type NoticeTone } from "./ui/components.js";
import { createRunCard, type DashboardRunSummary } from "./run-card.js";
import { createOutcomeOverviewCard, createOutcomeOverviewSurface, projectOutcomeOverview, type RunOutcomesOverview } from "./outcome-overview.js";
import { A2uiDomRenderer, type DashboardA2uiAction } from "./a2ui-renderer.js";
import { createRunOperationsSurface, projectRunOperations } from "./run-operations.js";
import type { JEV_PROFILE_ID } from "./jev-selection.js";
import { suggestedJevProfile } from "./jev-selection.js";
import type { JevAssessmentState, JevRating, JevResult } from "./jev-panel.js";
import { createJevFeedbackOverviewCard, type JevFeedbackSummary } from "./jev-feedback-overview.js";
import { createRunDetailsSurface, projectRunDetails } from "./run-details-surface.js";
import { DASHBOARD_REFRESH_INTERVAL_MS } from "./refresh-policy.js";
import { safeHttpUrlForDisplay } from "./ui/safe-url.js";
import { captureListFocus, restoreListFocus, setListFocusKey } from "./ui/list-focus.js";
import {
  formatEventLabel,
  formatEventPayloadValue,
  formatMachineLabel,
  formatTimestamp,
  RUN_STATUS_OPTIONS,
} from "./presentation.js";
import { buildRunListPath, filterAndSortRuns, type RunSortOrder } from "./run-list.js";
import { mergeRecentRunList } from "./run-list-state.js";
import { fleetActionConfirmation, renderFleetNodes, type FleetAction, type FleetNode } from "./fleet.js";

interface OAuthRegistration {
  client_id: string;
}

interface OAuthTokenResponse {
  access_token: string;
}

interface DashboardRunListResponse {
  runs: DashboardRunSummary[];
  publicationStatusAvailable: boolean;
}

interface DashboardRunDetail extends DashboardRunSummary {
  outcomeSummary: string | null;
  taskMode: string;
  publishMode: string;
  publishedUrl: string | null;
  changedFileCount: number | null;
  failureClass: string | null;
  failureMessage: string | null;
  exitCode: number | null;
}

interface LoadedRunDetails {
  detail: DashboardRunDetail;
  artifacts: DashboardArtifact[];
  eventPage: DashboardRunEventsResponse;
}

interface JevDecisionResponse extends JevResult {}

interface DashboardArtifact {
  id: string;
  name: string;
  size: number;
}

interface DashboardArtifactListResponse {
  artifacts: DashboardArtifact[];
}

interface DashboardRunEventsResponse {
  events: DashboardRunEvent[];
  nextAfter: number;
  hasMore: boolean;
}

interface DashboardRunEvent {
  sequence: number;
  type: string;
  stage: string | null;
  step: string | null;
  timestamp: string;
  payload: Record<string, string | number | boolean>;
}

const notice = requiredElement<HTMLElement>("#notice");
const runsSection = requiredElement<HTMLElement>("#runs");
const outcomeOverview = requiredElement<HTMLElement>("#outcome-overview");
const jevFeedbackOverview = requiredElement<HTMLElement>("#jev-feedback-overview");
const runIntelligence = requiredElement<HTMLElement>("#run-intelligence");
const runControls = requiredElement<HTMLElement>("#run-controls");
const fleetPanel = requiredElement<HTMLElement>("#fleet-panel");
const fleetNodes = requiredElement<HTMLElement>("#fleet-nodes");
const fleetStatus = requiredElement<HTMLElement>("#fleet-status");
const fleetRefreshButton = requiredElement<HTMLButtonElement>("#fleet-refresh");
const connectButton = requiredElement<HTMLButtonElement>("#connect");
const accountLabel = requiredElement<HTMLElement>("#account");
const refreshButton = requiredElement<HTMLButtonElement>("#refresh");
const statusFilter = requiredElement<HTMLSelectElement>("#status-filter");
const runSearch = requiredElement<HTMLInputElement>("#run-search");
const runSort = requiredElement<HTMLSelectElement>("#run-sort");
const runCount = requiredElement<HTMLElement>("#run-count");
const updatedLabel = requiredElement<HTMLElement>("#updated");
const snackbar = createSnackBarController(requiredElement<HTMLElement>("#snackbar"));
const oauthKeys = ["state", "verifier", "clientId", "redirectUri"] as const;
let accessToken: string | null = null;
let oauthClientId: string | null = null;
let runRefreshTimer: ReturnType<typeof setInterval> | null = null;
let fleetRefreshTimer: ReturnType<typeof setInterval> | null = null;
let isLoadingRuns = false;
let isLoadingFleet = false;
let pendingRunReset = false;
let runsById = new Map<string, DashboardRunSummary>();
const expandedRunIds = new Set<string>();
const runDetailsById = new Map<string, LoadedRunDetails>();
const loadingRunDetailsById = new Map<string, symbol>();
const jevStatesByRunId = new Map<string, JevAssessmentState>();
const loadingEventRunIds = new Set<string>();
let publicationStatusAvailable = true;
const runOperationsRenderer = new A2uiDomRenderer(runIntelligence, handleRunOperationsAction);
const outcomeOverviewRenderer = new A2uiDomRenderer(outcomeOverview, () => undefined);
const runDetailsRenderers = new Map<string, A2uiDomRenderer>();

populateStatusFilter();
setDashboardVisible(false);

connectButton.addEventListener("click", () => {
  if (accessToken) void signOut();
  else void connect();
});

renderAuthUi(connectButton, accountLabel, "signed-out");
void finishSignIn();

refreshButton.addEventListener("click", () => void loadRuns({ reset: true }));
fleetRefreshButton.addEventListener("click", () => void loadFleetNodes());
runSearch.addEventListener("input", renderRuns);
runSort.addEventListener("change", renderRuns);
statusFilter.addEventListener("change", () => {
  expandedRunIds.clear();
  renderRuns();
});
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible") void refreshRunsInBackground();
});

async function connect() {
  renderAuthUi(connectButton, accountLabel, "signing-in");
  setNotice("Opening GitHub sign-in…", "info");
  try {
    const redirectUri = `${location.origin}/dashboard/`;
    const registration = await fetchJson<OAuthRegistration>("/oauth/register", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        client_name: "Soyuz Run Dashboard",
        redirect_uris: [redirectUri],
        grant_types: ["authorization_code"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
        scope: "soyuz:read soyuz:fleet:manage",
      }),
    });
    const verifier = randomString(64);
    const state = randomString(32);
    const challenge = await codeChallenge(verifier);
    sessionStorage.setItem("soyuz.dashboard.state", state);
    sessionStorage.setItem("soyuz.dashboard.verifier", verifier);
    sessionStorage.setItem("soyuz.dashboard.clientId", registration.client_id);
    sessionStorage.setItem("soyuz.dashboard.redirectUri", redirectUri);

    const authorize = new URL("/oauth/authorize", location.origin);
    authorize.searchParams.set("client_id", registration.client_id);
    authorize.searchParams.set("redirect_uri", redirectUri);
    authorize.searchParams.set("response_type", "code");
    authorize.searchParams.set("code_challenge", challenge);
    authorize.searchParams.set("code_challenge_method", "S256");
    authorize.searchParams.set("state", state);
    authorize.searchParams.set("scope", "soyuz:read soyuz:fleet:manage");
    authorize.searchParams.set("resource", `${location.origin}/`);
    location.assign(authorize);
  } catch {
    setNotice("We couldn't start sign-in. Please try again. If the problem continues, contact your Soyuz administrator.", "danger");
    renderAuthUi(connectButton, accountLabel, "signed-out");
  }
}

async function finishSignIn() {
  const params = new URL(location.href).searchParams;
  const code = params.get("code");
  if (!code) return;
  if (!oauthStateMatches(params)) {
    setNotice("We couldn't verify this sign-in. Please start again.", "danger");
    renderAuthUi(connectButton, accountLabel, "signed-out");
    return;
  }

  renderAuthUi(connectButton, accountLabel, "signing-in");
  setNotice("Completing sign-in…", "info");
  try {
    const token = await exchangeAuthorizationCode(code);
    accessToken = token.access_token;
    oauthClientId = sessionStorage.getItem("soyuz.dashboard.clientId");
    if (typeof accessToken !== "string" || !accessToken || !oauthClientId) {
      throw new Error("OAuth token response was incomplete");
    }
    const identity = await apiJson<{ githubLogin: string }>("/dashboard/api/me");
    if (typeof identity.githubLogin !== "string") throw new Error("OAuth identity response was invalid");
    clearOAuthState();
    history.replaceState(null, "", "/dashboard/");
    renderAuthUi(connectButton, accountLabel, "signed-in", identity.githubLogin);
    setDashboardVisible(true);
    await loadRuns({ reset: true });
    await loadFleetNodes();
    startRunRefresh();
    startFleetRefresh();
  } catch {
    clearOAuthState();
    if (accessToken && oauthClientId) {
      try {
        await revokeAccessToken(accessToken, oauthClientId);
      } catch {
        // Clear local sign-in state even when the provider cannot confirm revocation.
      }
    }
    clearLocalSession("We couldn't complete sign-in. Please try again.", "danger");
  }
}

async function signOut() {
  const token = accessToken;
  const clientId = oauthClientId;
  accessToken = null;
  oauthClientId = null;
  renderAuthUi(connectButton, accountLabel, "signing-out");
  stopRunRefresh();
  stopFleetRefresh();
  isLoadingFleet = false;
  runsSection.replaceChildren();
  fleetNodes.replaceChildren();
  fleetStatus.textContent = "";
  outcomeOverview.replaceChildren();
  jevFeedbackOverview.replaceChildren();
  runOperationsRenderer.clear();
  outcomeOverviewRenderer.clear();
  clearRunDetailsRenderers();
  runDetailsById.clear();
  loadingRunDetailsById.clear();
  jevStatesByRunId.clear();
  loadingEventRunIds.clear();
  expandedRunIds.clear();
  setDashboardVisible(false);
  setNotice("Signing out…", "info");

  try {
    if (token && clientId) await revokeAccessToken(token, clientId);
    clearLocalSession("You're signed out.", "success");
  } catch {
    clearLocalSession("You're signed out on this page. We couldn't confirm that your token was revoked; it will expire within one hour.", "warning");
  }
}

function clearLocalSession(message: string, tone: NoticeTone = "info"): void {
  accessToken = null;
  oauthClientId = null;
  isLoadingRuns = false;
  isLoadingFleet = false;
  pendingRunReset = false;
  stopRunRefresh();
  stopFleetRefresh();
  runsById = new Map();
  runDetailsById.clear();
  loadingRunDetailsById.clear();
  jevStatesByRunId.clear();
  loadingEventRunIds.clear();
  expandedRunIds.clear();
  updatedLabel.textContent = "";
  runsSection.replaceChildren();
  fleetNodes.replaceChildren();
  fleetStatus.textContent = "";
  outcomeOverview.replaceChildren();
  jevFeedbackOverview.replaceChildren();
  runOperationsRenderer.clear();
  outcomeOverviewRenderer.clear();
  clearRunDetailsRenderers();
  setDashboardVisible(false);
  renderAuthUi(connectButton, accountLabel, "signed-out");
  setNotice(message, tone);
}

function oauthStateMatches(params: URLSearchParams): boolean {
  const state = params.get("state");
  return Boolean(state && state === sessionStorage.getItem("soyuz.dashboard.state"));
}

async function exchangeAuthorizationCode(code: string): Promise<OAuthTokenResponse> {
  return fetchJson<OAuthTokenResponse>("/oauth/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        client_id: sessionStorage.getItem("soyuz.dashboard.clientId") ?? "",
        redirect_uri: sessionStorage.getItem("soyuz.dashboard.redirectUri") ?? "",
        code_verifier: sessionStorage.getItem("soyuz.dashboard.verifier") ?? "",
        resource: `${location.origin}/`,
      }),
    });
}

function clearOAuthState() {
  for (const key of oauthKeys) sessionStorage.removeItem(`soyuz.dashboard.${key}`);
}

async function loadRuns(options: { reset: boolean; quiet?: boolean; refreshFirstPage?: boolean }): Promise<void> {
  const token = accessToken;
  if (!token) return;
  if (isLoadingRuns) {
    if (options.reset) pendingRunReset = true;
    return;
  }
  startRunListLoad(options);
  try {
    const result = await apiJson<DashboardRunListResponse>(buildRunListPath());
    if (acceptRunListResponse(token, options, result)) void loadOutcomeOverview(token);
  } catch {
    showRunListError(token, options);
  } finally {
    finishRunListLoad(token, options);
  }
}

function startRunListLoad(options: { reset: boolean; quiet?: boolean; refreshFirstPage?: boolean }): void {
  isLoadingRuns = true;
  if (options.quiet) return;
  setButtonBusy(refreshButton, true, "Loading runs…");
  runsSection.setAttribute("aria-busy", "true");
  setNotice("Loading recent runs…", "info");
}

function acceptRunListResponse(
  token: string,
  options: { reset: boolean; refreshFirstPage?: boolean },
  result: DashboardRunListResponse,
): boolean {
  if (token !== accessToken || !Array.isArray(result.runs)) return false;
  runsById = mergeRecentRunList(runsById, result.runs, options.reset || Boolean(options.refreshFirstPage));
  pruneRunUiState(runsById);
  publicationStatusAvailable = result.publicationStatusAvailable !== false;
  const focusMoved = renderRuns();
  renderRunOperations();
  updatedLabel.textContent = `Last refreshed ${new Date().toLocaleTimeString()}`;
  if (!focusMoved) setNotice("", "info");
  return true;
}

function showRunListError(token: string, options: { quiet?: boolean }): void {
  if (token === accessToken && !options.quiet) setNotice("We couldn't load runs. Please try again shortly.", "danger");
}

function finishRunListLoad(token: string, options: { quiet?: boolean }): void {
  runsSection.removeAttribute("aria-busy");
  if (token !== accessToken) return;
  isLoadingRuns = false;
  if (!options.quiet) {
    setButtonBusy(refreshButton, false);
  }
  if (!pendingRunReset) return;
  pendingRunReset = false;
  void loadRuns({ reset: true });
}

function pruneRunUiState(retainedRuns: ReadonlyMap<string, DashboardRunSummary>): void {
  for (const runId of [...expandedRunIds]) {
    if (!retainedRuns.has(runId)) expandedRunIds.delete(runId);
  }
  for (const runId of [...runDetailsById.keys()]) {
    if (retainedRuns.has(runId)) continue;
    runDetailsRenderers.get(runId)?.dispose();
    runDetailsRenderers.delete(runId);
    runDetailsById.delete(runId);
  }
  for (const runId of [...loadingRunDetailsById.keys()]) {
    if (!retainedRuns.has(runId)) loadingRunDetailsById.delete(runId);
  }
}

async function loadOutcomeOverview(token: string): Promise<void> {
  const [overviewResult, feedbackResult] = await Promise.allSettled([
    apiJson<RunOutcomesOverview>("/dashboard/api/outcomes"),
    apiJson<JevFeedbackSummary>("/dashboard/api/analysis/feedback-summary"),
  ]);
  if (token !== accessToken) return;
  if (overviewResult.status === "fulfilled") {
    try {
      outcomeOverviewRenderer.render(createOutcomeOverviewSurface(), projectOutcomeOverview(overviewResult.value) as unknown as Record<string, unknown>);
    } catch {
      outcomeOverviewRenderer.clear();
      outcomeOverview.replaceChildren(createOutcomeOverviewCard(overviewResult.value, document));
    }
  }
  jevFeedbackOverview.replaceChildren(createJevFeedbackOverviewCard(
    feedbackResult.status === "fulfilled" ? feedbackResult.value : { profiles: [] },
    document,
    feedbackResult.status === "fulfilled",
  ));
}

function renderRuns(): boolean {
  const loadedRuns = [...runsById.values()];
  const order = runSort.value as RunSortOrder;
  const runs = filterAndSortRuns(loadedRuns, runSearch.value, order, statusFilter.value || null);
  const focusSnapshot = captureListFocus(runsSection, document.activeElement);
  clearRunDetailsRenderers();
  runsSection.replaceChildren(...runs.map(renderRun));
  if (runs.length === 0) {
    const empty = document.createElement("p");
    empty.className = "notice notice--empty run-list-empty";
    empty.textContent = loadedRuns.length > 0
      ? "No recent runs match your search and status filter. Clear the search or choose a different status."
      : statusFilter.value
        ? "No recent runs match this status filter."
        : "No runs yet. Runs submitted to Soyuz will appear here.";
    runsSection.append(empty);
  }
  const runLabel = loadedRuns.length === 1 ? "run" : "runs";
  runCount.textContent = loadedRuns.length === 0
    ? "No recent runs"
    : `Showing ${runs.length} of ${loadedRuns.length} recent ${runLabel}`;
  const focusResult = restoreListFocus(runsSection, focusSnapshot, runsSection);
  const focusMoved = focusResult === "missing-item" || focusResult === "missing-control";
  if (focusResult === "missing-item") {
    setNotice("The focused run is no longer visible. Focus moved to the recent runs list.", "info");
  } else if (focusResult === "missing-control") {
    setNotice("The focused action is no longer available. Focus moved to the recent runs list.", "info");
  }
  return focusMoved;
}

function renderRunOperations(): void {
  runOperationsRenderer.render(
    createRunOperationsSurface(),
    projectRunOperations([...runsById.values()], Date.now(), publicationStatusAvailable) as unknown as Record<string, unknown>,
  );
}

function handleRunOperationsAction(action: DashboardA2uiAction): void {
  switch (action.name) {
    case "select_run": {
      const runId = action.context.runId;
      if (typeof runId !== "string" || !runsById.has(runId)) return;
      const card = [...runsSection.querySelectorAll<HTMLElement>(".run-card")]
        .find((item) => item.dataset.runId === runId);
      if (!card) return;
      card.scrollIntoView?.({ behavior: "smooth", block: "center" });
      const details = card.querySelector<HTMLDetailsElement>(".run-card__details");
      if (!details) return;
      expandedRunIds.add(runId);
      details.open = true;
      if (details.dataset.loaded !== "yes" && details.dataset.loading !== "yes") {
        const content = details.querySelector<HTMLElement>(".details-content");
        if (content) void loadRunDetails(runId, details, content);
      }
      break;
    }
    case "refresh_runs":
      void loadRuns({ reset: true });
      break;
    case "reset_filters":
      statusFilter.value = "";
      runSearch.value = "";
      runSort.value = "newest";
      expandedRunIds.clear();
      void loadRuns({ reset: true });
      break;
  }
}

async function runJevAssessment(runId: string, profileId: JEV_PROFILE_ID): Promise<void> {
  const token = accessToken;
  if (!token) return;
  jevStatesByRunId.set(runId, { profileId, status: "loading" });
  renderRuns();
  try {
    const result = await apiJson<JevDecisionResponse>("/dashboard/api/analysis/decisions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ profileId, runId }),
    });
    if (token !== accessToken) return;
    jevStatesByRunId.set(runId, {
      status: "complete",
      profileId,
      result,
      rating: null,
      message: "Advisory result received. Review the run record before taking consequential action.",
    });
  } catch (error) {
    if (token !== accessToken) return;
    const message = jevAssessmentErrorMessage(error);
    jevStatesByRunId.set(runId, { profileId, status: "error", message });
  }
  renderRuns();
}

async function submitJevFeedback(runId: string, profileId: JEV_PROFILE_ID, rating: JevRating): Promise<void> {
  const token = accessToken;
  const current = jevStatesByRunId.get(runId);
  if (!token || current?.status !== "complete" || !current.result || current.feedbackBusy) return;
  jevStatesByRunId.set(runId, { ...current, feedbackBusy: true, feedbackMessage: "Saving rating…" });
  renderRuns();
  try {
    await apiJson("/dashboard/api/analysis/feedback", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ profileId, runId, rating }),
    });
    if (token !== accessToken) return;
    jevStatesByRunId.set(runId, {
      ...current,
      rating,
      feedbackBusy: false,
      feedbackMessage: "Rating recorded; JEV's answer was not saved.",
    });
  } catch (error) {
    if (token !== accessToken) return;
    jevStatesByRunId.set(runId, {
      ...current,
      feedbackBusy: false,
      feedbackMessage: error instanceof HttpError && error.status === 429
        ? "The feedback limit was reached. Wait a minute before trying again."
        : "The rating could not be recorded. Please try again.",
    });
  }
  renderRuns();
}

function renderRun(run: DashboardRunSummary): HTMLElement {
  const card = createRunCard(run, {
    ownerDocument: document,
    now: Date.now(),
    expanded: expandedRunIds.has(run.runId),
    jevState: jevStatesByRunId.get(run.runId),
    onJevAssess: runJevAssessment,
    onJevFeedback: submitJevFeedback,
    onCopyId: (runId) => {
      const clipboard = navigator.clipboard;
      if (!clipboard) {
        snackbar.show("Clipboard access isn't available. You can select and copy the technical ID from run metadata.", "warning");
        return;
      }
      void clipboard.writeText(runId).then(
        () => { snackbar.show("Technical run ID copied.", "success"); },
        () => { snackbar.show("We couldn't copy the technical run ID. You can select and copy it from run metadata.", "danger"); },
      );
    },
    onDetailsToggle: (currentRun, details, content, expanded) => {
      if (expanded) {
        expandedRunIds.add(currentRun.runId);
        if (details.dataset.loaded !== "yes" && details.dataset.loading !== "yes") {
          const cached = runDetailsById.get(currentRun.runId);
          if (cached) renderLoadedRunDetails(details, content, cached);
          else void loadRunDetails(currentRun.runId, details, content);
        }
      } else {
        expandedRunIds.delete(currentRun.runId);
      }
    },
  });
  if (expandedRunIds.has(run.runId)) {
    const details = card.querySelector<HTMLDetailsElement>(".run-card__details");
    const content = details?.querySelector<HTMLElement>(".details-content");
    const cached = runDetailsById.get(run.runId);
    if (details && content && cached) renderLoadedRunDetails(details, content, cached);
    else if (details && content && loadingRunDetailsById.has(run.runId)) renderRunDetailsLoading(details, content);
  }
  return card;
}

async function loadRunDetails(runId: string, details: HTMLDetailsElement, content: HTMLElement): Promise<void> {
  const token = accessToken;
  if (!token || loadingRunDetailsById.has(runId)) return;
  const requestId = Symbol(runId);
  loadingRunDetailsById.set(runId, requestId);
  renderRunDetailsLoading(details, content);
  try {
    const [detail, artifacts, eventPage] = await Promise.all([
      apiJson<DashboardRunDetail>(`/dashboard/api/runs/${encodeURIComponent(runId)}`),
      apiJson<DashboardArtifactListResponse>(`/dashboard/api/runs/${encodeURIComponent(runId)}/artifacts`),
      apiJson<DashboardRunEventsResponse>(`/dashboard/api/runs/${encodeURIComponent(runId)}/events?limit=100`),
    ]);
    if (token !== accessToken || !runsById.has(runId) || loadingRunDetailsById.get(runId) !== requestId) return;
    const loaded = { detail, artifacts: artifacts.artifacts, eventPage };
    runDetailsById.set(runId, loaded);
    const current = findMountedRunDetails(runId);
    if (current) renderLoadedRunDetails(current.details, current.content, loaded);
  } catch {
    if (token !== accessToken || !runsById.has(runId) || loadingRunDetailsById.get(runId) !== requestId) return;
    const current = findMountedRunDetails(runId);
    if (!current) return;
    current.content.replaceChildren();
    const error = document.createElement("p");
    error.className = "notice notice--danger";
    error.textContent = "We couldn't load this run's details. Please try again.";
    const retry = setListFocusKey(document.createElement("button"), "details-retry");
    retry.className = "button button--secondary";
    retry.type = "button";
    retry.textContent = "Try again";
    retry.addEventListener("click", () => void loadRunDetails(runId, current.details, current.content));
    current.content.append(error, retry);
  } finally {
    const isCurrentRequest = loadingRunDetailsById.get(runId) === requestId;
    if (isCurrentRequest) loadingRunDetailsById.delete(runId);
    delete details.dataset.loading;
    if (isCurrentRequest) {
      const current = findMountedRunDetails(runId);
      if (current) delete current.details.dataset.loading;
    }
  }
}

function renderRunDetailsLoading(details: HTMLDetailsElement, content: HTMLElement): void {
  details.dataset.loading = "yes";
  content.replaceChildren();
  const loading = document.createElement("p");
  loading.className = "meta";
  loading.textContent = "Loading run details…";
  content.append(loading);
}

function findMountedRunDetails(runId: string): { details: HTMLDetailsElement; content: HTMLElement } | null {
  const card = [...runsSection.querySelectorAll<HTMLElement>(".run-card")]
    .find((item) => item.dataset.runId === runId);
  const details = card?.querySelector<HTMLDetailsElement>(".run-card__details");
  const content = details?.querySelector<HTMLElement>(".details-content");
  return details && content ? { details, content } : null;
}

function renderLoadedRunDetails(details: HTMLDetailsElement, content: HTMLElement, loaded: LoadedRunDetails): void {
  runDetailsRenderers.get(loaded.detail.runId)?.dispose();
  runDetailsRenderers.delete(loaded.detail.runId);
  content.replaceChildren();
  const runId = loaded.detail.runId;
  const profileId = suggestedJevProfile(loaded.detail);
  const projection = projectRunDetails({
    run: {
      runId,
      displayId: loaded.detail.displayId,
      status: loaded.detail.status,
      stage: loaded.detail.stage,
      taskMode: loaded.detail.taskMode,
      publishMode: loaded.detail.publishMode,
      origin: loaded.detail.origin,
      retryOf: loaded.detail.retryOf,
      outcomeSummary: loaded.detail.outcomeSummary,
      failureClass: loaded.detail.failureClass ?? null,
      exitCode: loaded.detail.exitCode,
      changedFileCount: loaded.detail.changedFileCount,
      publicationStatusAvailable: loaded.detail.publicationStatusAvailable !== false,
      publication: loaded.detail.publication ?? null,
      legacyPublished: loaded.detail.legacyPublished === true,
    },
    events: loaded.eventPage.events.map((event) => ({
      sequence: event.sequence, type: event.type, stage: event.stage, step: event.step,
      timestamp: event.timestamp, payload: event.payload,
    })),
    artifacts: loaded.artifacts,
  });
  const renderer = new A2uiDomRenderer(content, (action) => handleRunDetailsAction(runId, loaded, action));
  try {
    renderer.render(createRunDetailsSurface({ showJevAction: Boolean(profileId), showLoadMore: loaded.eventPage.hasMore }), projection as unknown as Record<string, unknown>);
    runDetailsRenderers.set(runId, renderer);
  } catch {
    renderer.dispose();
    appendRunSummary(content, loaded.detail);
    appendRunEvents(content, loaded.detail.runId, loaded.eventPage);
    appendRunArtifacts(content, loaded.detail.runId, loaded.artifacts);
  }
  if (loaded.detail.failureMessage) {
    const failure = document.createElement("p");
    failure.className = "notice notice--warning";
    failure.textContent = `Failure details · ${loaded.detail.failureMessage.slice(0, 1_000)}`;
    content.appendChild(failure);
  }
  const publishedUrl = typeof loaded.detail.publishedUrl === "string" ? safeHttpUrlForDisplay(loaded.detail.publishedUrl) : null;
  if (publishedUrl) {
    const link = setListFocusKey(document.createElement("a"), "published-url");
    link.href = publishedUrl;
    link.target = "_blank";
    link.rel = "noopener noreferrer";
    link.textContent = "Open published URL";
    content.appendChild(link);
  }
  details.dataset.loaded = "yes";
}

function handleRunDetailsAction(runId: string, loaded: LoadedRunDetails, action: DashboardA2uiAction): void {
  if (action.context.runId !== runId) return;
  switch (action.name) {
    case "assess_run": {
      const profileId = suggestedJevProfile(loaded.detail);
      if (profileId) void runJevAssessment(runId, profileId);
      break;
    }
    case "download_artifact": {
      const artifactId = action.context.artifactId;
      const artifact = typeof artifactId === "string" ? loaded.artifacts.find((item) => item.id === artifactId) : undefined;
      if (artifact) void downloadArtifact(runId, artifact);
      break;
    }
    case "load_more_events":
      void loadMoreDetailEvents(runId, loaded);
      break;
  }
}

async function loadMoreDetailEvents(runId: string, loaded: LoadedRunDetails): Promise<void> {
  const token = accessToken;
  if (!token || !loaded.eventPage.hasMore || loadingEventRunIds.has(runId)) return;
  loadingEventRunIds.add(runId);
  try {
    const page = await apiJson<DashboardRunEventsResponse>(
      `/dashboard/api/runs/${encodeURIComponent(runId)}/events?after=${encodeURIComponent(loaded.eventPage.nextAfter)}&limit=100`,
    );
    if (token !== accessToken) return;
    if (page.nextAfter <= loaded.eventPage.nextAfter && page.events.length > 0) return;
    loaded.eventPage = {
      events: [...loaded.eventPage.events, ...page.events].slice(-500),
      nextAfter: page.nextAfter,
      hasMore: page.hasMore,
    };
    const details = [...runsSection.querySelectorAll<HTMLElement>(".run-card")]
      .find((item) => item.dataset.runId === runId)?.querySelector<HTMLDetailsElement>(".run-card__details");
    const content = details?.querySelector<HTMLElement>(".details-content");
    if (details && content) renderLoadedRunDetails(details, content, loaded);
  } catch {
    if (token === accessToken) setNotice("We couldn't load more run activity. Please try again.", "warning");
  } finally {
    loadingEventRunIds.delete(runId);
  }
}

function clearRunDetailsRenderers(): void {
  for (const renderer of runDetailsRenderers.values()) renderer.dispose();
  runDetailsRenderers.clear();
}

function appendRunSummary(container: HTMLElement, detail: DashboardRunDetail): void {
  const publishedUrl = typeof detail.publishedUrl === "string" ? safeHttpUrlForDisplay(detail.publishedUrl) : null;
  const section = document.createElement("section");
  section.className = "run-details__section";
  const heading = document.createElement("h3");
  heading.textContent = "Summary";
  const summary = document.createElement("p");
  summary.className = "run-summary";
  summary.textContent = detail.outcomeSummary || "No outcome summary was reported by the execution host.";
  const facts = createDefinitionList([
    ["Origin", formatRunOrigin(detail.origin)],
    ["Retry of", detail.retryOf || "Not reported"],
    ["Task", formatMachineLabel(detail.taskMode)],
    ["Publishing", formatMachineLabel(detail.publishMode)],
    ["Changed files", detail.changedFileCount === null ? "Not reported" : String(detail.changedFileCount)],
    ["Exit code", detail.exitCode === null ? "Not reported" : String(detail.exitCode)],
    ["Failure class", formatMachineLabel(detail.failureClass)],
    ["Failure details", detail.failureMessage ? detail.failureMessage.slice(0, 1_000) : "Not reported"],
    ["Published URL", publishedUrl || "Not reported"],
    ["Publication state", detail.publicationStatusAvailable === false ? "Unavailable" : detail.publication ? formatMachineLabel(detail.publication.state) : detail.legacyPublished ? "Legacy published" : "No record"],
    ["Publication attempts", detail.publication ? String(detail.publication.attemptCount) : "Not reported"],
    ["Next publication retry", detail.publication?.nextAttemptAt ? formatTimestamp(detail.publication.nextAttemptAt) : "Not scheduled"],
  ], "data-list run-summary-facts");
  section.append(heading, summary, facts);
  if (publishedUrl) {
    const link = setListFocusKey(document.createElement("a"), "summary-published-url");
    link.href = publishedUrl;
    link.target = "_blank";
    link.rel = "noopener noreferrer";
    link.textContent = "Open published URL";
    section.append(link);
  }
  container.append(section);
}

function formatRunOrigin(origin: DashboardRunSummary["origin"] | null | undefined): string {
  if (!origin?.type || !origin.id) return "Not reported";
  return `${formatMachineLabel(origin.type)} (${origin.id})`;
}

function appendRunEvents(container: HTMLElement, runId: string, page: DashboardRunEventsResponse): void {
  const section = document.createElement("section");
  section.className = "run-details__section event-history";
  const heading = document.createElement("h3");
  heading.textContent = "Activity";
  section.append(heading);
  if (!page.events.length) {
    const empty = document.createElement("p");
    empty.className = "notice notice--empty";
    empty.textContent = "No activity has been recorded for this run yet.";
    section.append(empty);
  } else {
    const list = document.createElement("ol");
    appendRunEventItems(list, page.events);
    section.append(list);
    if (page.hasMore) {
      const button = setListFocusKey(document.createElement("button"), "load-older-events");
      button.type = "button";
      button.className = "button button--secondary load-older-events";
      button.dataset.after = String(page.nextAfter);
      button.textContent = "Load older activity";
      button.addEventListener("click", () => void loadOlderRunEvents(runId, list, button));
      section.append(button);
    }
  }
  container.append(section);
}

function appendRunEventItems(list: HTMLOListElement, events: DashboardRunEvent[]): void {
  for (const event of events) {
    const item = document.createElement("li");
    const title = document.createElement("strong");
    title.className = "event-title";
    title.textContent = formatEventLabel(event.type);
    const meta = document.createElement("p");
    meta.className = "meta";
    meta.textContent = [event.stage && formatMachineLabel(event.stage), event.step && formatMachineLabel(event.step), formatTimestamp(event.timestamp)].filter(Boolean).join(" · ");
    item.append(title, meta);
    const fields = Object.entries(event.payload);
    if (fields.length) {
      item.append(createDefinitionList(
        fields.map(([key, value]): [string, string] => [formatMachineLabel(key), formatEventPayloadValue(key, value)]),
        "data-list event-payload",
      ));
    }
    list.append(item);
  }
}

async function loadOlderRunEvents(runId: string, list: HTMLOListElement, button: HTMLButtonElement): Promise<void> {
  const token = accessToken;
  if (!token || button.disabled) return;
  button.disabled = true;
  button.textContent = "Loading older activity…";
  try {
    const after = Number(button.dataset.after);
    const page = await apiJson<DashboardRunEventsResponse>(
      `/dashboard/api/runs/${encodeURIComponent(runId)}/events?after=${encodeURIComponent(after)}&limit=100`,
    );
    if (token !== accessToken) return;
    appendRunEventItems(list, page.events);
    button.dataset.after = String(page.nextAfter);
    button.hidden = !page.hasMore;
    button.textContent = "Load older activity";
  } catch {
    if (token === accessToken) {
      button.disabled = false;
      button.textContent = "Try again";
    }
  } finally {
    if (token === accessToken) button.disabled = false;
  }
}

function appendRunArtifacts(container: HTMLElement, runId: string, artifacts: DashboardArtifact[]): void {
  const section = document.createElement("section");
  section.className = "run-details__section";
  const heading = document.createElement("h3");
  heading.textContent = "Files";
  section.append(heading);
  if (!artifacts.length) {
    const empty = document.createElement("p");
    empty.className = "notice notice--empty";
    empty.textContent = "No artifacts are available in Soyuz for this run.";
    section.append(empty);
  } else {
    const list = document.createElement("div");
    list.className = "artifacts";
    for (const artifact of artifacts) list.append(createArtifactButton(runId, artifact));
    section.append(list);
  }
  container.append(section);
}

function createArtifactButton(runId: string, artifact: DashboardArtifact): HTMLButtonElement {
  const button = setListFocusKey(document.createElement("button"), `artifact:${artifact.id}`);
  button.className = "button button--secondary artifact-link";
  button.type = "button";
  button.textContent = `Download ${artifact.name} (${formatBytes(artifact.size)})`;
  button.addEventListener("click", () => void downloadArtifact(runId, artifact));
  return button;
}

async function downloadArtifact(runId: string, artifact: DashboardArtifact): Promise<void> {
  const token = accessToken;
  if (!token) return;
  try {
    const response = await fetch(`/dashboard/api/runs/${encodeURIComponent(runId)}/artifacts/${encodeURIComponent(artifact.id)}`, {
      headers: { authorization: `Bearer ${token}` },
      cache: "no-store",
    });
    if (!response.ok) {
      clearSessionWhenUnauthorized(new HttpError("download failed", response.status));
      throw new Error("download failed");
    }
    if (token !== accessToken) return;
    const blob = await response.blob();
    if (token !== accessToken) return;
    const objectUrl = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = objectUrl;
    link.download = artifact.name;
    link.click();
    URL.revokeObjectURL(objectUrl);
    snackbar.show("File download started.", "success");
  } catch {
    if (token === accessToken) setNotice("We couldn't download that file. It may have expired; please refresh and try again.", "danger");
  }
}

function populateStatusFilter(): void {
  for (const status of RUN_STATUS_OPTIONS) {
    const option = document.createElement("option");
    option.value = status.value;
    option.textContent = status.label;
    statusFilter.append(option);
  }
}

function setDashboardVisible(visible: boolean): void {
  runControls.hidden = !visible;
  outcomeOverview.hidden = !visible;
  jevFeedbackOverview.hidden = !visible;
  runIntelligence.hidden = !visible;
  fleetPanel.hidden = !visible;
  runsSection.hidden = !visible;
}

function setNotice(message: string, tone: NoticeTone): void {
  renderNotice(notice, message, tone);
}

async function apiJson<T = unknown>(path: string, init: RequestInit = {}): Promise<T> {
  try {
    const headers = new Headers(init.headers);
    headers.set("authorization", `Bearer ${accessToken}`);
    return await fetchJson<T>(path, { ...init, headers, cache: "no-store" });
  } catch (error) {
    clearSessionWhenUnauthorized(error);
    throw error;
  }
}

function clearSessionWhenUnauthorized(error: unknown): void {
  if (accessToken && error instanceof HttpError && (error.status === 401 || error.status === 403)) {
    clearLocalSession("Your sign-in has expired or access has changed. Sign in again to continue.", "danger");
  }
}

function randomString(byteCount: number): string {
  const bytes = crypto.getRandomValues(new Uint8Array(byteCount));
  return base64Url(bytes);
}

async function codeChallenge(verifier: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  return base64Url(new Uint8Array(digest));
}

function base64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function formatBytes(bytes: number): string {
  return bytes < 1_000_000 ? `${Math.ceil(bytes / 1_000)} KB` : `${(bytes / 1_000_000).toFixed(1)} MB`;
}

function startRunRefresh(): void {
  stopRunRefresh();
  runRefreshTimer = setInterval(() => void refreshRunsInBackground(), DASHBOARD_REFRESH_INTERVAL_MS);
}

function stopRunRefresh(): void {
  if (runRefreshTimer !== null) clearInterval(runRefreshTimer);
  runRefreshTimer = null;
}

async function refreshRunsInBackground(): Promise<void> {
  if (!accessToken || document.visibilityState !== "visible") return;
  await loadRuns({ reset: false, quiet: true, refreshFirstPage: true });
  await loadFleetNodes(true);
}

async function loadFleetNodes(quiet = false): Promise<void> {
  const token = accessToken;
  if (!token || isLoadingFleet) return;
  isLoadingFleet = true;
  fleetPanel.setAttribute("aria-busy", "true");
  if (!quiet) setButtonBusy(fleetRefreshButton, true, "Loading fleet…");
  try {
    const result = await apiJson<{ nodes: FleetNode[] }>("/dashboard/api/fleet/nodes");
    if (token !== accessToken || !Array.isArray(result.nodes)) return;
    renderFleetNodes(fleetNodes, result.nodes, (action, node, capabilities) => {
      void applyFleetAction(action, node, capabilities);
    });
    fleetStatus.className = "fleet-status";
    fleetStatus.textContent = `Updated ${new Date().toLocaleTimeString()}. Online, idle, busy, stale, and unknown are based on heartbeat and canonical run state.`;
  } catch {
    if (token === accessToken) {
      fleetStatus.className = "fleet-status fleet-status--warning";
      fleetStatus.textContent = "Fleet status is unavailable. Refresh to try again.";
    }
  } finally {
    if (token === accessToken) {
      isLoadingFleet = false;
      fleetPanel.removeAttribute("aria-busy");
      setButtonBusy(fleetRefreshButton, false);
    }
  }
}

async function applyFleetAction(action: FleetAction, node: FleetNode, capabilities: string[]): Promise<void> {
  const token = accessToken;
  if (!token) return;
  const expectedFingerprint = expectedFleetFingerprint(action, node);
  if (!expectedFingerprint) {
    setFleetWarning("The key fingerprint is unavailable. Refresh the fleet before taking action.");
    return;
  }
  if (!window.confirm(fleetActionConfirmation(action, node, capabilities))) return;
  fleetStatus.className = "fleet-status";
  fleetStatus.textContent = `${action[0]!.toUpperCase()}${action.slice(1)} request in progress for ${node.nodeId}.`;
  await submitFleetAction(token, action, node, capabilities, expectedFingerprint);
}

function expectedFleetFingerprint(action: FleetAction, node: FleetNode): string | undefined {
  return action === "rotate" ? node.rotation?.fingerprint : node.fingerprint;
}

async function submitFleetAction(
  token: string,
  action: FleetAction,
  node: FleetNode,
  capabilities: string[],
  expectedFingerprint: string,
): Promise<void> {
  try {
    await apiJson(`/dashboard/api/fleet/nodes/${encodeURIComponent(node.nodeId)}/actions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        action,
        expectedFingerprint,
        ...(action === "approve" ? { capacity: 1, capabilities } : {}),
      }),
    });
    if (token !== accessToken) return;
    await loadFleetNodes(true);
    fleetStatus.textContent = `${action[0]!.toUpperCase()}${action.slice(1)} recorded for ${node.nodeId}.`;
  } catch (error) {
    if (token !== accessToken) return;
    const code = error instanceof HttpError ? error.code : undefined;
    setFleetWarning(code
      ? `The ${action} action was not completed (${code}). Refresh fleet status before retrying.`
      : `The ${action} action was not completed. Refresh fleet status before retrying.`);
  }
}

function setFleetWarning(message: string): void {
  fleetStatus.className = "fleet-status fleet-status--warning";
  fleetStatus.textContent = message;
}

function startFleetRefresh(): void {
  stopFleetRefresh();
  fleetRefreshTimer = setInterval(() => {
    if (document.visibilityState === "visible") void loadFleetNodes(true);
  }, 30_000);
}

function stopFleetRefresh(): void {
  if (fleetRefreshTimer !== null) clearInterval(fleetRefreshTimer);
  fleetRefreshTimer = null;
}

function requiredElement<T extends Element>(selector: string): T {
  const element = document.querySelector<T>(selector);
  if (!element) throw new Error(`Dashboard is missing required element ${selector}`);
  return element;
}
