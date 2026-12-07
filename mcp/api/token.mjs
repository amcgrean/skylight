import { deps, preflight } from '../lib/config.mjs';
import { token } from '../lib/oauth.mjs';

export const POST = (req) => token(req, deps(req));
export const OPTIONS = preflight;
