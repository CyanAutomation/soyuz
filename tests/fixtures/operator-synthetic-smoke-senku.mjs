let callCount = 0;

const answers = {
  needs_followup: { type: "noul", noul: 0.8, probabilities: { false: 0.2, true: 0.8 }, confidence: null },
  likely_area: {
    type: "choice",
    choice: "execution",
    probabilities: { execution: 0.8, control_plane: 0.1, unknown: 0.1 },
    confidence: 0.75,
  },
  severity: {
    type: "score",
    score: 1,
    legend: { "0": "Routine", "1": "Needs review", "2": "Urgent" },
    probabilities: { "0": 0.1, "1": 0.8, "2": 0.1 },
    confidence: 0.8,
  },
};

export default {
  async fetch(request) {
    if (new URL(request.url).pathname === "/__test/calls") {
      return new Response(String(callCount), { headers: { "content-type": "text/plain" } });
    }

    callCount += 1;
    return Response.json({
      schemaVersion: "1",
      requestId: "dec-00000000-0000-4000-8000-000000000001",
      status: "completed",
      profileId: "run_operations_triage_v1",
      profileVersion: "1",
      provider: "jev",
      model: "typesafe/jev-test",
      answers,
      result: answers,
      usage: { input_tokens: 120, output_tokens: 80, cost: 0.002 },
      durationMs: 1,
      attemptCount: 1,
    }, { headers: { "content-type": "application/json" } });
  },
};
