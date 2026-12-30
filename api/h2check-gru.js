/** Probe (region gru1): can this Vercel region reach voz.vn/api over HTTP/2? Temporary — delete after check. */

import { relayFrom, reply, runCheck } from './_h2probe.js';

export default async function handler(request, response) {
  return reply(await runCheck(relayFrom(request)), response);
}
