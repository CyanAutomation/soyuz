export type SenkuProviderAnswerStyle = "baseline" | "strongly_positive";

export function createProviderSuccessResponse(
  providerRequest: Record<string, unknown> | undefined,
  style: SenkuProviderAnswerStyle = "baseline",
): Response {
  if (!providerRequest || !isRecord(providerRequest.questions)) {
    throw new Error("The provider mock needs the captured typed question set.");
  }

  const positive = style === "strongly_positive";
  const questions = providerRequest.questions;
  const answers: Record<string, unknown> = {};
  for (const [key, questionValue] of Object.entries(questions)) {
    if (!isRecord(questionValue)) throw new Error("The provider mock received an invalid question.");
    const question = questionValue;
    if (question.type === "noul") {
      const confidence = positive ? 0.99 : 0.8;
      answers[key] = { type: "noul", noul: confidence };
    } else if (question.type === "choice") {
      if (!isRecord(question.criteria)) throw new Error("The provider mock received invalid choice criteria.");
      const choices = Object.keys(question.criteria);
      const selected = positive && choices.includes("consistent") ? "consistent" : choices[0];
      if (!selected) throw new Error("The provider mock received an empty choice set.");
      answers[key] = {
        type: "choice",
        choice: selected,
        probabilities: Object.fromEntries(choices.map((choice) => [choice, choice === selected ? 1 : 0])),
        confidence: positive ? 0.99 : null,
      };
    } else if (question.type === "score") {
      if (!Array.isArray(question.criteria) || !question.criteria.every((criterion) => typeof criterion === "string")) {
        throw new Error("The provider mock received invalid score criteria.");
      }
      const criteria = question.criteria;
      if (criteria.length === 0) throw new Error("The provider mock received an empty score criteria set.");
      const score = positive ? criteria.length - 1 : 0;
      const scoreKeys = criteria.map((_criterion, index) => String(index));
      answers[key] = {
        type: "score",
        score,
        legend: Object.fromEntries(criteria.map((criterion, index) => [String(index), criterion])),
        probabilities: Object.fromEntries(scoreKeys.map((item) => [item, Number(item) === score ? 1 : 0])),
        confidence: positive ? 0.99 : null,
      };
    } else {
      throw new Error("The provider mock received an unsupported question type.");
    }
  }

  return new Response(JSON.stringify({
    model: "typesafe/jev-cross-worker-test",
    answers,
    usage: { input_tokens: 10, output_tokens: 5 },
  }), { headers: { "content-type": "application/json" } });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}
