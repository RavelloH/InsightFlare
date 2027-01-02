// Runs inside workerd, in front of the application: sets what Cloudflare's edge
// sets on a request. Without the visitor's address all visitors without an ID
// would count as one, and IP rules and sign-in limits would not work.

/**
 * workerd gives the visitor's address with the port, which changes with each
 * connection: 192.0.2.1:50000 or [2001:db8::1]:50000. A socket for both
 * versions gives an IPv4 address as [::ffff:192.0.2.1]:50000.
 */
const plainAddress = (address) =>
  address
    .replace(/^\[([^\]]*)\](?::\d+)?$/, "$1")
    .replace(/^(\d+\.\d+\.\d+\.\d+):\d+$/, "$1")
    .replace(/^::ffff:(?=\d+\.\d+\.\d+\.\d+$)/i, "");

export default {
  async fetch(request, env) {
    const headers = new Headers(request.headers);
    const url = new URL(request.url);
    let address = request.cf?.clientIp ?? "";

    // Only a proxy of the operator's own may say who the visitor is.
    if (env.TRUST_PROXY === "1") {
      const forwarded = headers.get(env.CLIENT_IP_HEADER);
      // The last entry is the one that the nearest proxy added itself.
      address = forwarded?.split(",").at(-1)?.trim() || address;
      if (headers.get("x-forwarded-proto")?.trim() === "https")
        url.protocol = "https:";
    }
    // Whatever else the request says about its way here, a visitor may have
    // written. The application builds links from the protocol.
    for (const name of [...headers.keys()])
      if (/^(?:cf-|x-forwarded-|x-real-ip$|true-client-ip$)/.test(name))
        headers.delete(name);
    if (address) headers.set("cf-connecting-ip", plainAddress(address));
    headers.set("x-forwarded-proto", url.protocol.slice(0, -1));

    const response = await env.APP.fetch(
      new Request(url, new Request(request, { headers })),
      // No country or network yet: that needs a local address database.
      { cf: env.PLACE },
    );
    // A browser refuses a Secure cookie from http://<address>, which would make
    // signing in on a home network impossible.
    const cookies = response.headers.getSetCookie();
    if (url.protocol === "https:" || cookies.length === 0) return response;
    const plain = new Response(response.body, response);
    plain.headers.delete("set-cookie");
    for (const cookie of cookies)
      plain.headers.append("set-cookie", cookie.replace(/;\s*Secure\b/i, ""));
    return plain;
  },
};
