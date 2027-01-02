// Runs inside workerd, in front of the application: sets what Cloudflare's edge
// sets on a request. Without the visitor's address all visitors without an ID
// would count as one, and IP rules and sign-in limits would not work.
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
    } else {
      headers.delete("x-forwarded-for");
      headers.delete("x-real-ip");
    }
    for (const name of [...headers.keys()])
      if (name.startsWith("cf-")) headers.delete(name);
    if (address) headers.set("cf-connecting-ip", address);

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
