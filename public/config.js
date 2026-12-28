/*
 * Both the local Node server and the Cloudflare Worker serve the page and API
 * from the same origin. Local Node uses SSE; hosted Cloudflare uses short
 * polling because Workers has no shared SSE process for this stateless API.
 */
const localDevelopment =
  (window.location.hostname === "localhost" || window.location.hostname === "127.0.0.1") &&
  window.location.port !== "8787";
window.YOUKONG_CONFIG = {
  apiBase: "",
  realtime: localDevelopment,
  pollMs: localDevelopment ? 3000 : 8000,
};
