let calls = 0;

export default {
  async fetch(request) {
    if (new URL(request.url).pathname === "/__test/calls") {
      return Response.json({ calls });
    }
    calls += 1;
    return Response.json({ error: { code: "UNEXPECTED_SENKU_CALL" } }, { status: 500 });
  },
};
