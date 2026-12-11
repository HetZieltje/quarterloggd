// Worker entry point (temporary stub for the route-test smoke test).
export default {
  async fetch(request, env, ctx) {
    return new Response('ok');
  },
  async scheduled(controller, env, ctx) {},
};