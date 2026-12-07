import { originOf, preflight } from '../lib/config.mjs';
import { serverMetadata } from '../lib/oauth.mjs';

export const GET = (req) => serverMetadata(originOf(req));
export const OPTIONS = preflight;
