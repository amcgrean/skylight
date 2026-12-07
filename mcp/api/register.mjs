import { deps, preflight } from '../lib/config.mjs';
import { register } from '../lib/oauth.mjs';

export const POST = (req) => register(req, deps(req));
export const OPTIONS = preflight;
