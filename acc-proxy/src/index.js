// acc.YOUR-SUBDOMAIN.workers.dev -> the main Worker (pdf-redeem), through a service binding.
//
// "/" shows the account store page (/acc), keeping ?order=... in the address.
// Buyer routes (/api/redeem, /api/config, /download/*) and static files pass through.
// Admin and Shopee routes don't exist on this address (404), so they only work on the main address.

const BLOCKED = [
  /^\/admin(\.html)?(\/|$)/,  // admin page (/admin, /admin.html, /admin/...)
  /^\/api\/admin(\/|$)/,       // admin API
  /^\/shopee(\/|$)/,           // Shopee push + shop connect
];

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (isBlocked(url.pathname)) return new Response("Not found", { status: 404 });
    if (url.pathname === "/") url.pathname = "/acc";
    return env.MAIN.fetch(new Request(url, request));
  },
};

// Check the path the way a server would read it: lower case, decoded (%61 = a), no repeated or trailing dots/slashes
function isBlocked(pathname) {
  let p = pathname;
  try {
    p = decodeURIComponent(pathname);
  } catch {
    return true; // broken encoding: refuse rather than guess
  }
  p = p.toLowerCase().replace(/\\/g, "/").replace(/\/{2,}/g, "/");
  p = new URL(p, "https://x").pathname; // resolves "./" and "../" that were hidden as %2e
  return BLOCKED.some((re) => re.test(p));
}
